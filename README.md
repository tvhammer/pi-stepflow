# pi-stepflow

Small interactive workflow runner: sequential steps, human gates, bounded
loop-backs, `when` conditions, `parallel` blocks, shell steps, per-step models,
template parameters.

- `src/core` – engine (no pi dependency): `runWorkflow(template, state, hooks)`
- `src/adapters/cli` – `stepflow` command; pauses at human gates and exits
- `src/adapters/pi` – pi extension (`/workflow`); each step = own in-memory pi session
- `examples/` – example workflows (YAML), usable right away

The package is called `pi-stepflow` (to tell it apart from other "stepflow" projects); the command it installs is `stepflow`,
and the run folder (`.stepflow/`) and `STEPFLOW_TEMPLATES` keep their names.

## Setup

    npm install
    npm link                                   # installs the `stepflow` command
    npm link @earendil-works/pi-coding-agent   # use the globally installed pi (run AFTER `npm link`)
    npm test

## Before the first run: models

The bundled examples use OpenRouter model ids (`openrouter/~anthropic/claude-opus-latest`, ...).
If you use other providers, run `pi --list-models` and edit the `model:` lines (format
`provider/model-id`). Steps without a `model:` use your pi default. stepflow checks all
models before starting and tells you which ones are unavailable.

## CLI

    # after `npm link` (see Setup) the command is simply `stepflow`

    stepflow list
    stepflow run dev-flow -p APP_NAME=todo -i "a small todo CLI"      # add --dry-run to just print prompts
    # ... runs the design step, then stops at the human checkpoint and prints:
    #       what to review, where the artifact is, and the resume commands
    stepflow resume <runId> --approve            # edits you made to the artifact file are used
    stepflow resume <runId> --revise "simpler"   # re-runs the design with your feedback
    stepflow resume <runId> --abort
    stepflow status

A gate can offer more send-back targets (`reviseOptions: [plan]`):

    stepflow resume <runId> --revise "plan is wrong" --to plan

When a gate reaches its `max` send-backs the run stays paused there (only approve/abort remain).
`stepflow chat <runId>` opens pi to discuss the open gate; the chat can write `decision.json`,
which a plain `stepflow resume <runId>` then applies.

Runs are stored in `<cwd>/.stepflow/runs/<runId>.json`; every step output is
also written as `<runId>/<step>-<iteration>.md`.

## Template format

    params:                       # {{NAME}} in prompts/commands; -p NAME=value
      APP_NAME: { required: true }
      TEST_CMD: { default: "npm test" }
    steps:
      - id: design
        model: provider/model-id  # per step; falls back to defaults.model
        prompt: "... {{APP_NAME}} {{input}}"
      - id: accept
        gate: human               # pauses; show: <stepId>; reviseTo: <stepId>; instructions: "..."
        show: design
      - id: implement
        tools: [read, edit, write, bash]
        prompt: "... {{design}} {{test.output}} {{review.notes}}"
      - id: test
        run: "{{TEST_CMD}}"       # shell step -> { exitCode, output }
        on: { when: "test.exitCode != 0", goto: implement, max: 3 }
      - id: review
        output: { verdict: "pass|fail", notes: "string" }   # structured JSON output
        on: { when: "review.verdict == fail", goto: implement, max: 2 }

- `{{step}}` is the latest output, `{{step.field}}` a field, `{{step@all}}` every iteration.
- `parallel: [ ...agent steps ]` runs steps concurrently.
- `when: "step.field == value"` skips a step unless true.

## In pi

    pi -e ./src/adapters/pi/extension.ts
    /workflow run dev-flow APP_NAME=todo build a small todo CLI
    /workflow resume

Templates are read from `.stepflow/templates/`, `workflows/` (in the project), then the bundled `examples/`.

## Keeping workflows in a separate repo

The tool and your workflow definitions can live in different repos. Point
stepflow at the definitions with either:

    export STEPFLOW_TEMPLATES=~/work/my-workflows          # several dirs: separate with ':'
    stepflow run dev-flow -t ~/work/my-workflows -p APP_NAME=x   # per call

Search order (first match for a template name wins): `-t` dirs, `$STEPFLOW_TEMPLATES`,
`<cwd>/.stepflow/templates`, `<cwd>/workflows`, `examples/` (ready-to-run samples; the lowest priority, so your own always win).
`resume` and `status` use the same search path, so keep the variable set (or pass `-t` again).
Run state and artifacts always go to `<cwd>/.stepflow/`, i.e. the project being worked on, not either repo.

### Layout of a workflows repo

    ai-workflows/
      photo/cull.yaml          -> stepflow run photo/cull
      photo/caption.yaml
      trading/daily-review.yaml
      dev/dev-flow.yaml

Folders are searched recursively. A template's id is its path without extension
(`photo/cull`); `name:` is optional and defaults to the id. Invalid YAML files are
skipped with a message instead of breaking the whole list. Run ids look like
`photo_cull-<timestamp>`.

## Safety notes

- A run created with `--dry-run` is marked as dry (`dry-` id prefix, `"dry": true` in its state). `resume` refuses to
  continue a dry run for real, and a real run with `--dry-run`, so placeholders never get approved as real work.
- Agent steps print a heartbeat every 30 s (`… code_review still working (3:30, 12 tool calls, last: read config.py)`).

## Guardrails

Agent steps run as you, with `bash`, `read`, `edit` and `write`. stepflow adds layers of protection. They stop
mistakes and prompt-injected behaviour; they are **not a security boundary** (pattern matching on shell commands
can be bypassed). For a real wall, run stepflow in an OS sandbox (bubblewrap, a separate user, a container).

Per step, in the template:

    - id: review
      tools: [read, bash]
      writes: []                 # [] = read-only, ["src/**", "tests/**", "verify.sh"] = allowlist; omitted = anywhere in the project
      timeout: 600               # seconds; default defaults.timeout, else 1800 (agent) / 900 (shell steps)
      allow: [install]           # opt-in exceptions to the bash guard: install | git-write | net-write

What is enforced:

- **Tool policy (every tool call, before it runs).** `read`/`grep`/`find`/`ls` only inside the project (plus /usr, /lib, /opt, /tmp);
  `write`/`edit` only inside the project and only on paths matching `writes`; `.git/` and `.stepflow/` are never writable.
  Never accessible: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/option-tools`, `~/.git-credentials`, `.env`, `*.env`, `*.pem`, ... .
  Symlinks are resolved first.
- **Bash guard.** Refuses `sudo`, `curl | sh`, uploads (`curl -d/-F/-X POST`, `nc`, `ssh`, `scp`), package installs, git history/remote
  changes (`push`, `commit`, `reset`, `checkout`, `restore`, `stash`, ...), env dumping, broad `rm -rf`, redirects into `~` or system dirs,
  and any mention of the protected locations above. `allow:` opens `install`, `git-write` or `net-write` for one step.
- **Scrubbed environment.** Child processes of `bash` never see variables that look like credentials (`*TOKEN*`, `*SECRET*`, `*KEY*`, `OPENROUTER_*`, `TASTY_*`, `SSH_AUTH_SOCK`, ...).
- **Changed-files check (after the step).** The project tree is hashed before and after; files changed outside `writes` fail the step
  (this catches what the tool policy cannot see, e.g. `bash -c 'echo x > f'`). Changes to `.git/hooks`, `.git/config` always fail.
  Git-ignored files are not covered; skipped when parallel steps overlap.
- **Timeouts.** Agent steps are aborted, shell steps killed (process group, exit code 124).
- **Audit log.** Every tool call, allowed or blocked, is appended to `.stepflow/runs/<runId>/audit.jsonl`; blocks are also printed.

### Sandbox (bubblewrap)

If `bwrap` is installed (and unprivileged user namespaces are allowed), the **bash tool of every agent step** runs inside it:

- the whole system is mounted read-only, **`$HOME` is replaced by an empty tmpfs** (no `~/.ssh`, `~/.config`, `~/.pi`, ...), `/tmp` is private,
  `/run/user`, the docker socket and other runtime sockets are hidden;
- the project directory is writable, or **read-only for `writes: []` steps**; `.git` is read-only, `.stepflow` is hidden,
  `.env`/`*.env` files in the project are masked with `/dev/null`;
- **no network** unless the step has `allow: [net]` (or `install` / `net-write`);
- own PID/IPC/UTS namespaces, all capabilities dropped, dies with the parent; `PATH` loses the entries under `$HOME`
  (make toolchains visible read-only with `STEPFLOW_SANDBOX_RO=~/.local/bin:~/.cargo/bin`).

Shell steps can opt in: `- { id: verify, run: "sh ./verify.sh", sandbox: true }` (same rules; `allow: [net]` for network).

Mode: `--sandbox auto|off|require` or `STEPFLOW_SANDBOX` (default `auto`: use it if available, otherwise print a warning and run
without isolation; `require` refuses to run without it). The pi built-in file tools (`read`/`write`/`edit`) run in the pi process, not in the sandbox;
they are covered by the tool policy above. Install: `sudo apt install bubblewrap`.

Known gaps: the file tools and the pi process itself are not sandboxed (and have network access to the model provider);
reads of anything inside the project (including git-ignored data) are allowed; `sandbox: true` is opt-in for shell steps.
