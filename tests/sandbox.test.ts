import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildBwrapArgs, findSecretFiles, makeSandboxer, probeBwrap, runShell, sandboxPath, wrapCommand } from "../src/index.ts";

const HOME = "/home/tester";
const yes = () => true;

test("bwrap args: read-only system, hidden home, project rw, .git ro, secrets masked, no net by default", () => {
  const a = buildBwrapArgs({ cwd: "/home/tester/p", home: HOME, extraRo: ["/home/tester/.local/bin"], hideFiles: ["/home/tester/p/.env"], exists: yes });
  const s = a.join(" ");
  assert.match(s, /--unshare-net/);
  assert.match(s, /--ro-bind \/ \//);
  assert.match(s, /--tmpfs \/home\/tester(?! )/);
  assert.match(s, /--ro-bind \/home\/tester\/\.local\/bin \/home\/tester\/\.local\/bin/);
  assert.match(s, /--bind \/home\/tester\/p \/home\/tester\/p/);
  assert.match(s, /--ro-bind \/home\/tester\/p\/\.git \/home\/tester\/p\/\.git/);
  assert.match(s, /--tmpfs \/home\/tester\/p\/\.stepflow/);
  assert.match(s, /--ro-bind \/dev\/null \/home\/tester\/p\/\.env/);
  assert.match(s, /--ro-bind \/dev\/null \/run\/docker\.sock/);
  assert.match(s, /--tmpfs \/run\/user/);
  // project bind must come after the home tmpfs, or it would be hidden
  assert.ok(a.indexOf("--tmpfs") < a.indexOf("--bind"));
  assert.ok(a.join(" ").indexOf("--tmpfs /home/tester ") < a.join(" ").indexOf("--bind /home/tester/p"));
});

test("bwrap args: read-only project, network on", () => {
  const s = buildBwrapArgs({ cwd: "/p", home: HOME, readOnlyProject: true, net: true, exists: yes }).join(" ");
  assert.ok(!s.includes("--unshare-net"));
  assert.match(s, /--ro-bind \/p \/p/);
  assert.ok(!/ --bind \/p /.test(s));
  assert.ok(!s.includes("--ro-bind /p/.git"));   // whole project is already read-only
});

test("wrapCommand quotes safely; sandboxPath drops hidden home entries", () => {
  const w = wrapCommand("echo 'a b'; echo \"$X\"", ["--chdir", "/p"]);
  assert.equal(w, `exec bwrap '--chdir' '/p' -- bash -c 'echo '\\''a b'\\''; echo "$X"'`);
  assert.equal(sandboxPath("/usr/bin:/home/tester/bin:/home/tester/.local/bin:/bin", HOME, ["/home/tester/.local/bin"]), "/usr/bin:/home/tester/.local/bin:/bin");
});

test("findSecretFiles finds .env and *.env, not examples or dependency dirs", () => {
  const d = mkdtempSync(join(tmpdir(), "sf-sec-"));
  mkdirSync(join(d, "cfg")); mkdirSync(join(d, "node_modules"));
  for (const f of [".env", "cfg/prod.env", ".env.example", "node_modules/x.env", "a.py"]) writeFileSync(join(d, f), "x");
  assert.deepEqual(findSecretFiles(d).sort(), [join(d, ".env"), join(d, "cfg", "prod.env")].sort());
});

test("modes: off is a no-op; require fails when bwrap is missing", () => {
  const off = makeSandboxer("/p", HOME, "off");
  assert.equal(off.enabled, false);
  assert.equal(off.wrap("ls"), "ls");
  const saved = process.env.PATH; process.env.PATH = "/nonexistent";
  try {
    // fresh probe with no bwrap on PATH
    assert.equal(probeBwrap(true).ok, false);
    assert.throws(() => makeSandboxer("/p", HOME, "require"), /unavailable/);
    const auto = makeSandboxer("/p", HOME, "auto");
    assert.equal(auto.enabled, false);
    assert.match(auto.warning!, /WITHOUT isolation/);
  } finally { process.env.PATH = saved; probeBwrap(true); }
});

const real = probeBwrap(true).ok;
test("REAL bwrap: secrets hidden, project writable, .git read-only, no network, host untouched", { skip: !real && "bwrap unavailable" }, async () => {
  const home = homedir();
  const d = mkdtempSync(join(home, ".sf-sandbox-test-"));
  try {
    execFileSync("git", ["-C", d, "init", "-q"]);
    writeFileSync(join(d, ".env"), "SECRET=1");
    writeFileSync(join(d, "keep.txt"), "k");
    const sb = makeSandboxer(d, home, "require");
    const run = (cmd: string, o: any = {}) => runShell(sb.wrap(cmd, o), d, 20);
    const sh = async (cmd: string, o: any = {}) => (await run(cmd, o));

    let r = await sh("echo ok > made.txt && cat made.txt");
    assert.deepEqual([r.exitCode, r.output.trim()], [0, "ok"]);
    assert.equal(readFileSync(join(d, "made.txt"), "utf8").trim(), "ok");   // project is really writable

    r = await sh(`ls ${home} | head -20`);                                   // home is an empty tmpfs apart from the project path
    assert.ok(!r.output.includes(".ssh") && !r.output.includes(".config") && !r.output.includes(".pi"), r.output);

    r = await sh(`cat ${home}/.config/option-tools/x 2>&1; ls ${home}/.ssh 2>&1`);
    assert.match(r.output, /No such file/);

    r = await sh("cat .env; echo rc=$?");
    assert.ok(!r.output.includes("SECRET=1"), r.output);                     // masked with /dev/null

    r = await sh("echo x > .git/hooks/pre-commit 2>&1; echo rc=$?");
    assert.match(r.output, /Read-only file system|rc=[1-9]/);
    assert.ok(!existsSync(join(d, ".git", "hooks", "pre-commit")));

    r = await sh("echo x > /etc/stepflow-test 2>&1; echo x > /usr/stepflow-test 2>&1; echo rc=$?");
    assert.match(r.output, /Read-only file system|Permission denied|rc=[1-9]/);

    r = await sh("echo hi > /tmp/inside && cat /tmp/inside");
    assert.equal(r.output.trim(), "hi");
    assert.ok(!existsSync("/tmp/inside"));                                   // private /tmp

    r = await sh("awk 'NR>2{gsub(\":\",\"\",$1); print $1}' /proc/net/dev");
    assert.equal(r.output.trim(), "lo");                                      // own network namespace: loopback only (/sys still shows host NICs)
    r = await sh("timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/53' 2>&1; echo rc=$?");
    assert.match(r.output, /rc=[1-9]/);
    const withNet = await sh("awk 'NR>2{gsub(\":\",\"\",$1); print $1}' /proc/net/dev", { net: true });
    assert.ok(withNet.output.trim().split("\n").length > 1, withNet.output);   // net: true keeps the host interfaces

    r = await sh("echo x > nope.txt 2>&1; echo rc=$?", { readOnlyProject: true });
    assert.match(r.output, /Read-only file system|rc=[1-9]/);
    assert.ok(!existsSync(join(d, "nope.txt")));

    r = await sh("sleep 30 & sleep 30", {});                                  // timeout still kills everything
  } finally { execFileSync("rm", ["-rf", d]); }
});
