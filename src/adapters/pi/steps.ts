/** Runs one agent step in a fresh in-memory pi session, under the stepflow guard. Shared by the pi extension and the CLI. */
import { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import type { Hooks } from "../../index.ts";
import { heartbeatLine, summarizeTool } from "../../core/progress.ts";
import { makePolicy } from "../../core/policy.ts";
import { makeSandboxer, sandboxModeFromEnv, type SandboxMode } from "../../core/sandbox.ts";
import { takeSnapshot, diffSnapshots, writeViolations } from "../../core/snapshot.ts";
import { guardExtension, type AuditEntry } from "./guard.ts";

export class StepTimeoutError extends Error {}
export class WriteViolationError extends Error {}

export interface StepRunnerOptions {
  cwd: string;
  fallbackModel?: any;
  signal?: AbortSignal;
  /** Receives a heartbeat line every `heartbeatMs` while an agent step is running. */
  onProgress?: (line: string) => void;
  heartbeatMs?: number;
  /** Receives one entry per tool call (allowed or blocked). */
  audit?: (e: AuditEntry) => void;
  /** Disable the guard (policy extension + write check). Only for tests/debugging. */
  unguarded?: boolean;
  /** bwrap sandbox for the bash tool: auto (use if available), off, require (fail if unavailable). Default: $STEPFLOW_SANDBOX or auto. */
  sandbox?: SandboxMode;
}

let activeSteps = 0;

export async function createStepRunner(o: StepRunnerOptions): Promise<Hooks["runStep"]> {
  const modelRuntime = await ModelRuntime.create();
  const heartbeatMs = o.heartbeatMs ?? 30_000;
  const sandbox = makeSandboxer(o.cwd, homedir(), o.sandbox ?? sandboxModeFromEnv());
  if (sandbox.warning) o.onProgress?.(`  ! ${sandbox.warning}`);
  else if (sandbox.enabled) o.onProgress?.("  sandbox: bwrap (bash runs with a read-only system, no home directory, private /tmp)");
  return async ({ step, prompt, model, tools, writes, timeout, allow }) => {
    let m = o.fallbackModel;
    if (model) {
      const [provider, ...rest] = model.split("/");
      m = modelRuntime.getModel(provider, rest.join("/"));
      if (!m) throw new Error(`Model not found: ${model} (step '${step.id}')`);
    }
    const net = !!allow?.some((a) => a === "net" || a === "install" || a === "net-write");
    const policy = makePolicy(o.cwd, homedir(), writes, allow, sandbox.enabled ? ["/usr", "/lib", "/lib64", "/opt"] : undefined);
    const resourceLoader = new DefaultResourceLoader({
      cwd: o.cwd, agentDir: getAgentDir(),
      extensionFactories: o.unguarded ? [] : [guardExtension(policy, step.id, o.audit, { sandbox, net, readOnlyProject: writes !== undefined && writes.length === 0 })],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: o.cwd, model: m, modelRuntime, tools, resourceLoader, sessionManager: SessionManager.inMemory(o.cwd),
    });
    o.signal?.addEventListener("abort", () => session.abort());

    const concurrent = activeSteps > 0;
    activeSteps++;
    const before = o.unguarded ? undefined : takeSnapshot(o.cwd);
    let overlapped = concurrent;
    const started = Date.now();
    let toolCalls = 0;
    let lastTool: string | undefined;
    let timedOut = false;
    const unsubscribe = session.subscribe((e: any) => {
      if (e.type === "tool_execution_start") { toolCalls++; lastTool = summarizeTool(e.toolName, e.args); }
    });
    const heartbeat = o.onProgress
      ? setInterval(() => o.onProgress!(heartbeatLine(step.id, Date.now() - started, toolCalls, lastTool)), heartbeatMs)
      : undefined;
    const timer = timeout ? setTimeout(() => { timedOut = true; void session.abort(); }, timeout * 1000) : undefined;
    try {
      await session.prompt(prompt);
      if (timedOut) throw new StepTimeoutError(`Step '${step.id}' timed out after ${timeout}s (${toolCalls} tool calls, last: ${lastTool ?? "none"}). Resume to retry it.`);
      const text = session.getLastAssistantText() ?? "";
      if (activeSteps > 1) overlapped = true;
      if (before) {
        if (overlapped) {
          o.onProgress?.(`  ! ${step.id}: parallel steps overlapped, skipping the changed-files check`);
        } else {
          const bad = writeViolations(diffSnapshots(before, takeSnapshot(o.cwd)), writes);
          if (bad.length) {
            throw new WriteViolationError(
              `Step '${step.id}' changed files outside its allowed writes${writes ? ` (${writes.length ? writes.join(", ") : "read-only"})` : ""}:\n  ${bad.join("\n  ")}\n` +
              `The changes are still in the working tree: inspect with 'git status', undo what you do not want, then 'stepflow resume' to retry the step.`);
          }
        }
      }
      return text;
    } catch (e) {
      if (timedOut && !(e instanceof StepTimeoutError)) throw new StepTimeoutError(`Step '${step.id}' timed out after ${timeout}s. Resume to retry it.`);
      throw e;
    } finally {
      activeSteps--;
      if (timer) clearTimeout(timer);
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe();
      session.dispose();
    }
  };
}

/** Returns a list of problems (unknown model or no credentials) for the given "provider/model" ids. */
export async function preflight(ids: string[]): Promise<string[]> {
  const rt = await ModelRuntime.create();
  const available = new Set((await rt.getAvailable()).map((m) => `${m.provider}/${m.id}`));
  return [...new Set(ids)].filter((id) => !available.has(id)).map((id) => `Model '${id}' is not available (unknown, or no API key). Run \`pi --list-models\`.`);
}

export function templateModels(t: { defaults?: { model?: string }; steps: any[] }): string[] {
  const out: string[] = [];
  if (t.defaults?.model) out.push(t.defaults.model);
  for (const s of t.steps) for (const x of s.parallel ?? [s]) if (x.model) out.push(x.model);
  return out;
}
