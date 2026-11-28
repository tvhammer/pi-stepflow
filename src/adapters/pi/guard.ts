/** pi extension that enforces the stepflow policy on one agent step. Created per step, loaded inline (no files). */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { checkBash, checkPath, scrubEnv, type Policy } from "../../core/policy.ts";
import type { Sandboxer } from "../../core/sandbox.ts";

export interface AuditEntry { time: string; step: string; tool: string; input: string; blocked?: string }

const PATH_TOOLS: Record<string, "read" | "write"> = { read: "read", grep: "read", find: "read", ls: "read", write: "write", edit: "write" };

function brief(v: unknown, n = 300): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export interface GuardOptions { sandbox?: Sandboxer; net?: boolean; readOnlyProject?: boolean }

export function guardExtension(policy: Policy, stepId: string, audit?: (e: AuditEntry) => void, g: GuardOptions = {}) {
  return (pi: ExtensionAPI) => {
    // Replace the built-in bash tool by one whose child processes get a scrubbed environment (no tokens/keys).
    const bash = createBashTool(policy.cwd, {
      spawnHook: (ctx) => {
        const sb = g.sandbox?.enabled ? g.sandbox : undefined;
        const env = (sb ? sb.env(scrubEnv(ctx.env)) : scrubEnv(ctx.env)) as any;
        return { ...ctx, env, command: sb ? sb.wrap(ctx.command, { net: g.net, readOnlyProject: g.readOnlyProject }) : ctx.command };
      },
    });
    pi.registerTool({ ...bash, execute: (id, params, signal, onUpdate) => bash.execute(id, params, signal, onUpdate) });

    pi.on("tool_call", async (event: any) => {
      const input = event.input ?? {};
      let reason: string | undefined;
      const kind = PATH_TOOLS[event.toolName];
      if (kind) reason = checkPath(policy, kind, input.path);
      else if (event.toolName === "bash") reason = checkBash(policy, String(input.command ?? ""));
      audit?.({ time: new Date().toISOString(), step: stepId, tool: event.toolName, input: brief(event.toolName === "bash" ? input.command : input.path ?? input), ...(reason ? { blocked: reason } : {}) });
      if (reason) return { block: true, reason: `stepflow policy: ${reason}` };
      return undefined;
    });
  };
}
