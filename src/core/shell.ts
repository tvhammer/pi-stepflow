import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_S = 900;

/** Runs a shell command; kills the whole process group after `timeoutS` seconds (exit code 124, like timeout(1)). */
export function runShell(command: string, cwd: string, timeoutS = DEFAULT_TIMEOUT_S): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const p = spawn(command, { shell: true, cwd, detached: true });
    let out = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-p.pid!, "SIGKILL"); } catch { p.kill("SIGKILL"); }
    }, timeoutS * 1000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => { clearTimeout(timer); resolve({ exitCode: 127, output: String(e) }); });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) out += `\n[stepflow: killed after ${timeoutS}s timeout]`;
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), output: out.length > 8000 ? "…" + out.slice(-8000) : out });
    });
  });
}
