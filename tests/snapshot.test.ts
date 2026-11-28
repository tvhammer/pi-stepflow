import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeSnapshot, diffSnapshots, writeViolations } from "../src/index.ts";

function repo(git: boolean) {
  const d = mkdtempSync(join(tmpdir(), "sf-snap-"));
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "a.py"), "a");
  writeFileSync(join(d, "keep.txt"), "k");
  writeFileSync(join(d, ".gitignore"), "ignored.log\n__pycache__/\n");
  if (git) {
    execFileSync("git", ["-C", d, "init", "-q"]);
    execFileSync("git", ["-C", d, "add", "-A"]);
    execFileSync("git", ["-C", d, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "x"]);
  }
  return d;
}

for (const git of [true, false]) {
  test(`snapshot diff detects add/change/remove (${git ? "git" : "walker"})`, () => {
    const d = repo(git);
    const before = takeSnapshot(d);
    writeFileSync(join(d, "src", "a.py"), "changed");
    writeFileSync(join(d, "new.py"), "n");
    rmSync(join(d, "keep.txt"));
    writeFileSync(join(d, "ignored.log"), "x");           // ignored: invisible (documented limit) in git mode
    mkdirSync(join(d, "__pycache__")); writeFileSync(join(d, "__pycache__", "x.pyc"), "x");
    const c = diffSnapshots(before, takeSnapshot(d));
    assert.deepEqual(c.added.filter((f) => f !== "ignored.log"), ["new.py"]);
    assert.deepEqual(c.changed, ["src/a.py"]);
    assert.deepEqual(c.removed, ["keep.txt"]);
    assert.ok(!c.added.some((f) => f.includes("__pycache__")));
  });
}

test("violations: writes allowlist and always-protected git hooks", () => {
  const d = repo(true);
  const before = takeSnapshot(d);
  mkdirSync(join(d, ".git", "hooks"), { recursive: true });
  writeFileSync(join(d, ".git", "hooks", "pre-commit"), "#!/bin/sh\nevil\n");
  writeFileSync(join(d, "src", "a.py"), "changed");
  writeFileSync(join(d, "docs.md"), "d");
  const c = diffSnapshots(before, takeSnapshot(d));
  assert.deepEqual(writeViolations(c, undefined), [".git/hooks/pre-commit"]);
  assert.deepEqual(writeViolations(c, ["src/**"]), [".git/hooks/pre-commit", "docs.md"]);
  assert.deepEqual(writeViolations(c, []), [".git/hooks/pre-commit", "docs.md", "src/a.py"]);
  assert.deepEqual(writeViolations(diffSnapshots(before, before), []), []);
});
