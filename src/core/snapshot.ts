/** Detect which files a step changed, by hashing the project tree before and after. No git operations that modify anything. */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, existsSync, lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { matchesAny } from "./policy.ts";

export type Snapshot = Map<string, string>;

const SKIP_DIRS = new Set([".git", "node_modules", "venv", ".venv", "__pycache__", ".stepflow", ".mypy_cache", ".pytest_cache", ".ruff_cache", "dist", "build"]);
/** Paths that are always watched (even when git-ignored): they can plant code that runs later outside any guard. */
const ALWAYS_WATCHED_FILES = [".git/config", ".git/HEAD", ".git/info/exclude"];
const ALWAYS_WATCHED_DIRS = [".git/hooks"];
/** A change to any of these is a violation no matter what `writes` says. */
export const ALWAYS_PROTECTED = [".git/**"];

function hashFile(abs: string): string {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return "symlink";
    if (st.size > 2_000_000) return `big:${st.size}:${st.mtimeMs}`;
    return createHash("sha1").update(readFileSync(abs)).digest("hex");
  } catch { return "MISSING"; }
}

function listFiles(cwd: string): string[] {
  if (existsSync(join(cwd, ".git"))) {
    try {
      const out = execFileSync("git", ["-C", cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 64 * 1024 * 1024 });
      return out.toString("utf8").split("\0").filter(Boolean);
    } catch { /* fall through to the walker */ }
  }
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name)); }
      else files.push(relative(cwd, join(dir, e.name)).split(sep).join("/"));
    }
  };
  walk(cwd);
  return files;
}

export function takeSnapshot(cwd: string): Snapshot {
  const snap: Snapshot = new Map();
  for (const f of listFiles(cwd)) snap.set(f, hashFile(join(cwd, f)));
  for (const f of ALWAYS_WATCHED_FILES) if (existsSync(join(cwd, f))) snap.set(f, hashFile(join(cwd, f)));
  for (const d of ALWAYS_WATCHED_DIRS) {
    const abs = join(cwd, d);
    if (existsSync(abs) && statSync(abs).isDirectory()) for (const n of readdirSync(abs)) snap.set(`${d}/${n}`, hashFile(join(abs, n)));
  }
  return snap;
}

export interface Changes { added: string[]; changed: string[]; removed: string[] }

export function diffSnapshots(before: Snapshot, after: Snapshot): Changes {
  const added: string[] = [], changed: string[] = [], removed: string[] = [];
  for (const [f, h] of after) {
    const b = before.get(f);
    if (b === undefined) { if (h !== "MISSING") added.push(f); }
    else if (b !== h) (h === "MISSING" ? removed : changed).push(f);
  }
  for (const f of before.keys()) if (!after.has(f)) removed.push(f);
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

/** Paths among the changes that the step was not allowed to touch. writes undefined = everything except ALWAYS_PROTECTED. */
export function writeViolations(c: Changes, writes?: string[]): string[] {
  const all = [...c.added, ...c.changed, ...c.removed];
  return all.filter((f) => matchesAny(f, ALWAYS_PROTECTED) || (writes !== undefined && !matchesAny(f, writes))).sort();
}
