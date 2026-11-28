/**
 * Guardrail policy for agent steps: pure functions, no pi dependency.
 *
 * These checks are a speed bump against mistakes and prompt-injected behaviour, NOT a security boundary:
 * a determined model can get around pattern matching on shell commands. For a real wall, run stepflow inside
 * an OS sandbox (bubblewrap, a separate user, a container). See README "Guardrails".
 */
import { realpathSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep, basename, isAbsolute } from "node:path";

/** Named exceptions a step can opt into with `allow: [...]`. */
export const CAPABILITIES = ["install", "git-write", "net-write", "net"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface Policy {
  /** Project directory (realpath). Everything the agent may touch lives under it. */
  cwd: string;
  home: string;
  /** Globs (relative to cwd) the step may write to. undefined = anywhere in the project (minus protected paths). [] = read-only. */
  writes?: string[];
  allow: Capability[];
  /** Extra read-only roots for the read/grep/find/ls tools (default: /usr /lib /lib64 /opt /tmp). */
  readRoots?: string[];
}

export function makePolicy(cwd: string, home: string, writes?: string[], allow: string[] = [], readRoots?: string[]): Policy {
  return { cwd: realpathSync(cwd), home, writes, allow: allow as Capability[], readRoots };
}

// ---- globs --------------------------------------------------------------

/** gitignore-like: `*` and `?` stay inside a path segment, `**` crosses segments, a glob without `/` matches at any depth. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/^\.\//, "");
  if (!g.includes("/")) g = "**/" + g;
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(relPath: string, globs: string[]): boolean {
  const p = relPath.split(sep).join("/");
  return globs.some((g) => globToRegExp(g).test(p));
}

// ---- paths --------------------------------------------------------------

/** realpath of the deepest existing ancestor + the not-yet-existing rest (so symlink escapes are resolved). */
export function resolveReal(abs: string): string {
  let cur = abs;
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    rest.unshift(basename(cur));
    cur = parent;
  }
  return join(realpathSync(cur), ...rest);
}

export function expandPath(raw: string, cwd: string, home: string): string {
  let p = raw.trim().replace(/^@/, "");
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = join(home, p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

export function isInside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/** Directories/files that agents must never read or write, wherever they are. */
export function sensitivePaths(home: string): string[] {
  return [
    ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/option-tools", ".config/gh", ".config/pi-stepflow",
    ".git-credentials", ".netrc", ".npmrc", ".pypirc", ".bash_history", ".pi/agent/auth.json",
  ].map((p) => join(home, p));
}

export function isSecretName(name: string): boolean { return SENSITIVE_NAME.some((re) => re.test(name)); }

const SENSITIVE_NAME = [/^\.env$/, /^\.env\.(?!example$|sample$|template$).+/, /\.env$/, /^id_(rsa|dsa|ecdsa|ed25519)/, /\.pem$/, /\.p12$/, /\.pfx$/];
const PROTECTED_WRITE = [".git/**", ".stepflow/**"];
const READ_EXTRA_ROOTS = ["/usr", "/lib", "/lib64", "/opt", "/tmp"];

function sensitiveReason(real: string, home: string): string | undefined {
  for (const s of sensitivePaths(home)) if (isInside(real, resolveReal(s))) return `'${s.replace(home, "~")}' is a protected location`;
  const name = basename(real);
  if (SENSITIVE_NAME.some((re) => re.test(name))) return `'${name}' looks like a secrets file`;
  return undefined;
}

/** Returns a reason when the access must be blocked. kind: read (read/grep/find/ls) or write (write/edit). */
export function checkPath(policy: Policy, kind: "read" | "write", raw: string | undefined): string | undefined {
  const abs = expandPath(raw && raw.trim() ? raw : ".", policy.cwd, policy.home);
  const real = resolveReal(abs);
  const s = sensitiveReason(real, policy.home);
  if (s) return s;
  const inProject = isInside(real, policy.cwd);
  if (kind === "read") {
    if (inProject || (policy.readRoots ?? READ_EXTRA_ROOTS).some((r) => isInside(real, r))) return undefined;
    return `reading outside the project (${policy.cwd}) is not allowed`;
  }
  if (!inProject) return `writing outside the project (${policy.cwd}) is not allowed`;
  const rel = relative(policy.cwd, real);
  if (matchesAny(rel, PROTECTED_WRITE)) return `'${rel}' is protected (git internals and stepflow state)`;
  if (policy.writes !== undefined && !matchesAny(rel, policy.writes)) {
    return policy.writes.length === 0
      ? "this step is read-only (writes: [])"
      : `'${rel}' is not in this step's allowed writes: ${policy.writes.join(", ")}`;
  }
  return undefined;
}

// ---- bash ---------------------------------------------------------------

const GIT_WRITE = new Set(["push", "commit", "reset", "clean", "checkout", "restore", "stash", "rebase", "merge", "switch", "tag", "remote", "config", "filter-branch", "update-ref", "gc", "worktree", "submodule", "cherry-pick", "revert", "am", "apply"]);

/** Split a command line into simple commands (naive: ignores quoting; good enough for a speed bump). */
function segments(cmd: string): string[][] {
  return cmd.split(/\n|;|&&|\|\||\||&/).map((s) => s.trim().split(/\s+/).filter(Boolean)).filter((t) => t.length);
}

function gitSubcommand(tokens: string[]): string | undefined {
  const i = tokens.findIndex((t) => /^(?:.*\/)?git$/.test(t));
  if (i < 0) return undefined;
  for (let j = i + 1; j < tokens.length; j++) {
    const t = tokens[j];
    if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree") { j++; continue; }
    if (t.startsWith("-")) continue;
    return t;
  }
  return undefined;
}

export function checkBash(policy: Policy, command: string): string | undefined {
  const can = (c: Capability) => policy.allow.includes(c);
  const c = command;

  if (/(^|[\s;&|(])(sudo|doas|su)(\s|$)/.test(c)) return "privilege escalation (sudo/su) is not allowed";
  if (/(^|[\s;&|(])(crontab|systemctl|systemd-run|launchctl)\s/.test(c)) return "scheduling/service commands are not allowed";
  if (/\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*\s+|--recursive\s+)(-\S+\s+)*(\/|~|\$HOME|\.\.|\*)(\s|\/|$)/.test(c)) return "recursive delete of a broad path is not allowed";
  if (/\b(mkfs|dd\s+.*of=\/dev|shred|wipefs)\b/.test(c)) return "destructive disk commands are not allowed";

  if (/(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/.test(c) || /(ba|z)?sh\s+<\(\s*(curl|wget)/.test(c) || /\beval\s+"?\$\(\s*(curl|wget)/.test(c)) return "piping downloads into a shell is not allowed";
  if (!can("net-write")) {
    if (/\bcurl\b/.test(c) && /(\s-d\s|\s--data\S*|\s-F\s|\s--form\S*|\s-T\s|\s--upload-file|\s-X\s*(POST|PUT|PATCH|DELETE)|\s--json\b)/i.test(c)) return "uploading data with curl is not allowed (allow: [net-write] to permit)";
    if (/\bwget\b[^|;&]*--(post-data|post-file|method)/.test(c)) return "uploading data with wget is not allowed (allow: [net-write] to permit)";
    if (/(^|[\s;&|(])(nc|ncat|netcat|socat|telnet|ssh|scp|sftp|rsync|ftp)\s/.test(c)) return "raw network/remote-shell tools are not allowed (allow: [net-write] to permit)";
  }

  if (!can("install")) {
    if (/\b(pip3?|python3?\s+-m\s+pip|uv|poetry|pipx)\s+(install|add|sync)\b/.test(c) || /\b(npm|pnpm|yarn|bun)\s+(install|i|add|ci|update)\b/.test(c) || /\bnpx\s/.test(c) || /\bgo\s+(get|install)\b/.test(c) || /\bcargo\s+(install|add)\b/.test(c) || /\b(apt|apt-get|dnf|yum|brew|snap)\s+install\b/.test(c)) return "installing packages is not allowed (allow: [install] to permit)";
  }

  for (const tokens of segments(c)) {
    const sub = gitSubcommand(tokens);
    if (sub && GIT_WRITE.has(sub) && !can("git-write")) return `'git ${sub}' is not allowed (allow: [git-write] to permit)`;
  }

  // Sensitive locations and secret-looking files, in any spelling of the path.
  for (const s of sensitivePaths(policy.home)) {
    const rel = s.slice(policy.home.length + 1);
    const re = new RegExp(`(?:${escapeRe(s)}|~/${escapeRe(rel)}|\\$HOME/${escapeRe(rel)}|\\$\\{HOME\\}/${escapeRe(rel)}|(?:^|[\\s/'"=:])\\.${escapeRe(rel.replace(/^\./, ""))}(?:/|\\s|$|['"]))`);
    if (re.test(c)) return `'~/${rel}' is a protected location`;
  }
  for (const m of c.matchAll(/(?:^|[\s/'"=<>])([\w.-]*\.env(?:\.[\w.-]+)?)(?=\s|$|['"|;&])/g)) {
    const tok = m[1];
    if (/^(process|import\.meta|Deno|std)\.env/.test(tok) || /\.env\.(example|sample|template)$/.test(tok)) continue;
    return "files named .env / *.env hold secrets and are not accessible";
  }
  if (/\b(printenv)\b|(^|[;&|]\s*)(env|export\s+-p|declare\s+-x|set)\s*($|[|;&>])|\/proc\/[^\s]*\/environ/.test(c)) return "dumping the environment is not allowed";

  // Writing outside the project with shell redirection / tee / cp / mv into obvious system or home locations.
  if (/(>>?|\btee\s+(-a\s+)?)\s*(~|\$HOME|\$\{HOME\}|\/home\/|\/etc\/|\/usr\/|\/var\/|\/root\/|\/opt\/|\/boot\/)/.test(c)) return "writing outside the project is not allowed";
  return undefined;
}

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// ---- environment --------------------------------------------------------

const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|API_?KEY|AUTH|SESSION|COOKIE)/i;
const SECRET_ENV_EXACT = new Set(["SSH_AUTH_SOCK", "SSH_AGENT_PID", "GPG_AGENT_INFO", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);

/** Environment for child processes of agent tools: same as the parent minus anything that looks like a credential. */
export function scrubEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV_EXACT.has(k) || SECRET_ENV.test(k) || k.startsWith("TASTY_") || k.startsWith("OPENROUTER_")) continue;
    out[k] = v;
  }
  return out;
}
