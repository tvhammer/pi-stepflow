/**
 * bubblewrap (bwrap) sandbox for the commands that agent steps run (the bash tool) and for shell steps that ask for it.
 * Layout inside the sandbox: whole system read-only, $HOME replaced by an empty tmpfs, private /tmp, no access to
 * the user's runtime dir / docker socket, the project directory writable (or read-only), .git read-only,
 * .stepflow hidden, secret-looking files in the project masked, optionally no network.
 * Pure helpers + a thin probe; requires `bwrap` on PATH and unprivileged user namespaces.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { delimiter, join, sep } from "node:path";
import { isSecretName } from "./policy.ts";

export type SandboxMode = "auto" | "off" | "require";

export function sandboxModeFromEnv(env = process.env): SandboxMode {
  const v = (env.STEPFLOW_SANDBOX ?? "auto").toLowerCase();
  if (v === "auto" || v === "off" || v === "require") return v;
  throw new Error(`STEPFLOW_SANDBOX must be auto, off or require (got '${env.STEPFLOW_SANDBOX}')`);
}

let probeCache: { ok: boolean; reason?: string } | undefined;
export function probeBwrap(force = false): { ok: boolean; reason?: string } {
  if (probeCache && !force) return probeCache;
  const r = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], { encoding: "utf8", timeout: 10_000 });
  if (r.error) probeCache = { ok: false, reason: (r.error as any).code === "ENOENT" ? "bwrap is not installed" : String(r.error) };
  else if (r.status !== 0) probeCache = { ok: false, reason: `bwrap failed: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`} (are unprivileged user namespaces allowed?)` };
  else probeCache = { ok: true };
  return probeCache;
}

export interface SandboxSpec {
  cwd: string;
  home: string;
  /** Project mounted read-only (read-only steps). */
  readOnlyProject?: boolean;
  /** Outbound network allowed. Default false. */
  net?: boolean;
  /** Extra read-only paths made visible (toolchains in $HOME, e.g. ~/.local/bin). */
  extraRo?: string[];
  /** Files in the project to mask with /dev/null (secrets). */
  hideFiles?: string[];
  exists?: (p: string) => boolean;
}

const MASK_DIRS = ["/run/user", "/run/dbus", "/run/containerd", "/run/podman"];
const MASK_FILES = ["/run/docker.sock", "/var/run/docker.sock"];

export function buildBwrapArgs(s: SandboxSpec): string[] {
  const ex = s.exists ?? existsSync;
  const a: string[] = ["--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL"];
  if (!s.net) a.push("--unshare-net");
  a.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", s.home);
  for (const p of s.extraRo ?? []) if (ex(p)) a.push("--ro-bind", p, p);
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };   // /var/run -> /run: mask each target once
  for (const d of new Set(MASK_DIRS.filter(ex).map(real))) a.push("--tmpfs", d);
  for (const f of new Set(MASK_FILES.filter(ex).map(real))) a.push("--ro-bind", "/dev/null", f);
  a.push(s.readOnlyProject ? "--ro-bind" : "--bind", s.cwd, s.cwd);
  if (!s.readOnlyProject && ex(join(s.cwd, ".git"))) a.push("--ro-bind", join(s.cwd, ".git"), join(s.cwd, ".git"));
  if (ex(join(s.cwd, ".stepflow"))) a.push("--tmpfs", join(s.cwd, ".stepflow"));
  for (const f of s.hideFiles ?? []) a.push("--ro-bind", "/dev/null", f);
  a.push("--chdir", s.cwd, "--setenv", "HOME", s.home, "--setenv", "GIT_OPTIONAL_LOCKS", "0");
  return a;
}

const shq = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;

/** One shell command line that runs `command` (via bash -c) inside bwrap. */
export function wrapCommand(command: string, args: string[]): string {
  return `exec bwrap ${args.map(shq).join(" ")} -- bash -c ${shq(command)}`;
}

/** Secret-looking files inside the project (.env, *.env, keys), found without descending into dependency dirs. */
export function findSecretFiles(cwd: string, maxDepth = 5): string[] {
  const skip = new Set([".git", "node_modules", "venv", ".venv", "__pycache__", ".stepflow"]);
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (depth < maxDepth && !skip.has(e.name)) walk(join(dir, e.name), depth + 1); }
      else if (e.isFile() && isSecretName(e.name)) out.push(join(dir, e.name));
    }
  };
  walk(cwd, 0);
  return out;
}

/** PATH without entries that are invisible inside the sandbox (directories under the hidden $HOME, unless made visible). */
export function sandboxPath(path: string | undefined, home: string, extraRo: string[]): string {
  return (path ?? "").split(delimiter).filter((p) => p && (!(p === home || p.startsWith(home + sep)) || extraRo.some((r) => p === r || p.startsWith(r + sep)))).join(delimiter);
}

export interface Sandboxer {
  enabled: boolean;
  /** Set when the mode is auto and bwrap is unavailable. */
  warning?: string;
  wrap(command: string, opts?: { net?: boolean; readOnlyProject?: boolean }): string;
  env(env: Record<string, string | undefined>): Record<string, string | undefined>;
}

export function makeSandboxer(cwd: string, home: string, mode: SandboxMode = sandboxModeFromEnv(), extraRoEnv = process.env.STEPFLOW_SANDBOX_RO): Sandboxer {
  const off: Sandboxer = { enabled: false, wrap: (c) => c, env: (e) => e };
  if (mode === "off") return off;
  const probe = probeBwrap();
  if (!probe.ok) {
    if (mode === "require") throw new Error(`STEPFLOW_SANDBOX=require but the sandbox is unavailable: ${probe.reason}`);
    return { ...off, warning: `sandbox unavailable (${probe.reason}); commands run WITHOUT isolation` };
  }
  const extraRo = (extraRoEnv ?? "").split(delimiter).filter(Boolean).map((p) => p.replace(/^~(?=\/|$)/, home));
  const hideFiles = findSecretFiles(cwd);
  return {
    enabled: true,
    wrap: (command, o = {}) => wrapCommand(command, buildBwrapArgs({ cwd, home, net: o.net, readOnlyProject: o.readOnlyProject, extraRo, hideFiles })),
    env: (e) => ({ ...e, PATH: sandboxPath(e.PATH, home, extraRo) }),
  };
}
