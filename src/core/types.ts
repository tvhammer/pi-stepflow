export type Step = AgentStep | ShellStep | GateStep | ParallelStep;

interface Base {
  id: string;
  /** Skip the step unless this holds. Format: "<stepId>[.field] == value" or "!=". */
  when?: string;
}

/** Loop-back: if the condition holds after this step, jump to another step (bounded). */
export interface Branching {
  on?: { when: string; goto: string; max?: number };
}

export interface AgentStep extends Base, Branching {
  prompt: string;
  /** e.g. "anthropic/claude-opus-4-5". Falls back to template.defaults.model. */
  model?: string;
  tools?: string[];
  /** Ask the step to return JSON with these fields; stored as an object in state. */
  output?: Record<string, string>;
  /** Globs (relative to the project) this step may write to. Omitted = anywhere in the project except protected paths; [] = read-only. */
  writes?: string[];
  /** Seconds before the step is aborted (default: defaults.timeout, else 1800). */
  timeout?: number;
  /** Opt-in exceptions to the bash guard: install | git-write | net-write. */
  allow?: string[];
}

/** Runs a shell command. Output is { exitCode, output }. Good for tests/builds. */
export interface ShellStep extends Base, Branching {
  run: string;
  /** Seconds before the command is killed (exit code 124). Default: defaults.timeout, else 900. */
  timeout?: number;
  /** Run inside the bwrap sandbox (project writable, no home, no network unless allow: [net]). */
  sandbox?: boolean;
  allow?: string[];
}

export interface GateStep extends Base {
  gate: "human";
  /** Step id whose output is shown to the human. */
  show?: string;
  /** Where to go on "revise" (feedback is stored at state[<gateId>].feedback). Default: previous agent step. */
  reviseTo?: string;
  /** Further steps the human may send the run back to (`--revise "..." --to <id>`). */
  reviseOptions?: string[];
  /** Max send-backs per target. When reached, the run stays paused: only approve/abort remain. */
  max?: number;
  /** Text shown to the human when the workflow pauses here. */
  instructions?: string;
}

export interface ParallelStep extends Base {
  parallel: AgentStep[];
}

export interface ParamDef {
  description?: string;
  default?: string;
  required?: boolean;
}

export interface Template {
  name: string;
  /** Set by the loader: path relative to the template dir, e.g. "photo/cull". */
  id?: string;
  description?: string;
  /** Named parameters, usable as {{NAME}} in prompts and commands. */
  params?: Record<string, ParamDef>;
  defaults?: { model?: string; tools?: string[]; timeout?: number };
  steps: Step[];
}

export type Value = string | Record<string, unknown>;

export type GateDecision =
  | { action: "approve" }
  | { action: "revise"; feedback: string; to?: string }
  | { action: "abort" }
  /** Save state and stop; resume later with a decision. */
  | { action: "pause" };

export interface RunState {
  template: string;
  input: string;
  params: Record<string, string>;
  /** Index of the next step to run (or the gate we are paused at). */
  cursor: number;
  /** Latest output per step id. */
  outputs: Record<string, Value>;
  /** Every output a step has produced, oldest first (iterations). */
  history: Record<string, Value[]>;
  /** Loop counters, keyed by "<fromStep>-><toStep>". */
  loops: Record<string, number>;
  /** Decision supplied on resume, consumed by the gate at the cursor. */
  decision?: GateDecision;
  /** Created with --dry-run: outputs are placeholders; such a run can never be continued for real. */
  dry?: boolean;
  status: "running" | "paused" | "done" | "aborted";
}

export interface Hooks {
  runStep(req: { step: AgentStep; prompt: string; model?: string; tools?: string[]; writes?: string[]; timeout?: number; allow?: string[] }): Promise<Value>;
  runShell?(req: { step: ShellStep; command: string; timeout?: number; sandbox?: boolean; allow?: string[] }): Promise<{ exitCode: number; output: string }>;
  askHuman(req: { step: GateStep; shown?: Value; state: RunState }): Promise<GateDecision>;
  onEvent?(e: { type: string; stepId?: string; detail?: string }): void;
  /** A step produced an output (iteration is 1-based). */
  onOutput?(stepId: string, value: Value, iteration: number): void | Promise<void>;
  /** Called after every state change; persist it for resume. */
  onState?(s: RunState): void | Promise<void>;
}
