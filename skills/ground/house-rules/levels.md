# Levels

A level says how much team tooling is here. Blocks name team moves; this file alone maps moves to tools.

## Detect the level

Pick the first that holds. Say which, once, when a block first uses a team move: `Level: hub, kinds claude, codex.`

| Level | Test |
|---|---|
| hub | You can call the dami hub's `team_ask` tool. Hosts may prefix the name, for example `mcp__dami__team_ask` or `mcp__plugin_dami_dami__team_ask`. A name listed only as a deferred tool counts: load it (ToolSearch `select:<name>` on Claude Code) and you are at hub |
| host | You have a subagent tool of your own. Check your tool list, don't assume |
| herdr | `HERDR_ENV=1`, or `herdr agent list` succeeds |
| solo | None of the above |

If you are inside a Deck thread (MCP server `deck`, `execute {op:"thread.roster"}` answers), read the file `deck-adapter.md` in the skill `house-rules`. It overrides the move table there.

The level `hub` means the dami hub, not the hub shape of a chart.

## Degrading

Levels degrade per move, not as a whole.

- **Hub not registered.** Hub MCP tools are visible only if the client registered the server. If your tool list lacks them, you aren't at hub, whatever another agent on this machine can do.
- **Other kinds.** At hub, `team_roster` lists the CLIs that can start. Elsewhere, check PATH for `claude`, `codex`, `opencode`, `vibe`, `agy`.

## Team moves

| Move | hub | host | herdr | solo |
|---|---|---|---|---|
| see team | `team_roster` | own tools, PATH | `herdr agent list` | self |
| board | `board` | bench `board.md` | bench `board.md` | bench `board.md` |
| dispatch | `team_ask {to, message: <packet>, mode, isolate, host}`, then `team_run`; or `team_send` to an agent already running | host subagent tool, packet as prompt | new workspace and agent (see Herdr dispatch) | do it next, in order |
| isolate | `isolate: true` on `team_ask`, which returns a branch | `git worktree add`, or the host's worktree option | `git worktree add`, workspace `--cwd` there | one branch at a time |
| claim files | `lease` | lead assigns files in `board.md` | same | not needed |
| hand over code | branch name in the report | branch name in the report | branch name in the report | commit |
| land | merge the branch | merge the branch | merge the branch | already there |
| race | several isolated `team_ask` runs on one brief, compare branches, the user keeps one | N workers, isolated, compare diffs | N workspaces | one attempt, and say no race ran |
| check | `team_ask` to another kind, read mode | fresh subagent, or an other-kind workspace if Herdr is up | other-kind workspace | clean second pass, labelled `self` |
| steer | `team_send` to a running agent. A headless run doesn't read its inbox, so stop it and re-ask with a better packet | subagent message, if supported | none | none |
| wait | On Claude Code, Monitor (load it first: ToolSearch `select:Monitor`) the Wake line team_ask returns, as given with its `--hub`, with `--timeout 0` appended, `timeout_ms` 1800000, re-armed on expiry; elsewhere `team_run {id, wait_seconds: 50}`, repeated | a background run under the host's Monitor tool (ToolSearch `select:Monitor` first; if absent, `run_in_background`), or `timeout 240 sh -c "until <done>; do sleep 15; done"` (on cmd.exe or PowerShell, the same loop in `node -e`), repeated | same as host | same as host |
| remember | `note` | bench `notes/` | bench `notes/` | bench `notes/` |
| budget | `timeout_minutes` on `team_ask` | stop condition in the brief, and `timeout` on heavy commands (Host budget) | same | same |
| look back | session logs | session logs | session logs | session logs |
| other machine | not available (a packet the user carries) | not available | not available | not available |

## Tool reach

Before a dispatch, check the card's tools against its row: web (WebFetch, WebSearch), gh and curl, Bash, commits, deferred tools. A missing tool means pick another row, or do that part in the lead.

| Dispatch | Web | gh, curl | Bash | Commit | Deferred tools |
|---|---|---|---|---|---|
| hub claude, read | allowed up front [untested] | view, list, api, curl | read-only commands only | no | ToolSearch `select:<name>` first [assumed] |
| hub claude, write | yes, from `docs/permissions.json` | yes | allowlist only, unless bypass | yes | same |
| hub codex | none: the read-only sandbox has no network [assumed] | no in read mode | yes | write mode only | none |
| hub opencode | [untested] | [untested] | write mode only [assumed] | write mode only | [untested] |
| hub vibe | `web_fetch`, `web_search` in both modes | write mode only, through bash | write mode only | write mode only [observed] | write mode: hub tools (`board`, `lease`, `skills`) once `damistack link` registered the hub in Vibe [observed]. Read mode: none, since its tool allowlist can't name MCP tools [observed]. No Claude tools |
| hub agy | search only, no page fetch: it goes through `curl`, which is denied [observed] | no | allowlist only: look-only commands in read mode, plus git and common build and test tools in write mode. An unlisted command ends the run as `failed` [observed] | write mode only, no push [observed] | write mode: hub tools. Read mode: none |
| host subagent (Agent tool) | only what the lead's settings allow; agent frontmatter doesn't grant it [reported] | same | same | same | ToolSearch first |
| Herdr or host claude session | the session's own settings [assumed] | same | same | yes | ToolSearch first |

Confirm a named MCP tool against the tool list, never from memory. A schema error or hook timeout: see the file `safe-ops.md` in this skill.

## Models

Never let a helper inherit the lead's model. At host on Claude Code, start the role's plugin agent and pass no model: its frontmatter pins model, effort and tools, and a passed model overrides it. Through `team_ask`, Herdr or a non-plugin subagent, pass `model` (or `--model`) from this table. Re-checks go to `dami:checker`, and fix-ups of 2 files or fewer to a Sonnet worker.

| Role | Model | Agent at host |
|---|---|---|
| Lead, including its finish-line pass and the message that closes a turn | Opus 5.5, the session model. Never the top-price tier for orchestration or Bash | none |
| Implementation worker, mechanical card (spec, tests or exact edits given) | DeepSeek V4.1 Flash: `team_ask {to: 'vibe', mode: 'write', isolate: true}`, no model passed. Sonnet 5.5 at medium effort when the card needs Claude-only tools (skills, MCP, deferred tools) or a vibe run failed | none for vibe; else the worker agent, started with `model: sonnet` |
| Implementation worker, open card (design, taste, unclear cause, cross-module) | Opus 5.5 at medium effort, high for the hardest card | `dami:worker` |
| Sub-lead (a lead under the top lead) over mechanical cards only: its packets and status replies | Sonnet 5.5 | none |
| Scout, checker of mechanical claims, chores (run, wait, scrape, fetch, rename) | DeepSeek V4.1 Flash through `team_ask {to: 'vibe'}`: read mode for scouting and checks, write mode for chores that run commands. Sonnet 5.5 when vibe is missing or failed; Haiku 5.5 for pure polling | none for vibe; else `dami:scout`, `dami:checker` |
| Judge, root cause | Opus 5.5 at high effort. The top tier only for a named card, short-lived: after two failed runs, or when the user names it | `dami:judge` |

Cap effort at xhigh, and raise it one step only with a stated reason.

Vibe runs default to DeepSeek V4.1 Flash (`deepseek-v4-1-flash-1017`, Mistral-hosted, 1M context). `DAMI_VIBE_MODEL` or `model` picks another Vibe alias, and `effort` becomes `--thinking` (none, low, high, max). Its runs reported $0.00 in Vibe's export, since the Vibe plan covers Mistral-hosted models [observed]. Once `damistack link` has registered the hub in Vibe, a vibe write worker joins the hub as `vibe-<run id>` (parallel runs in one folder each under their own name), gets the worker card, and can take its own leases and read skills with the `skills` tool [observed]. Its packet still carries the card, file paths, the test command and "commit on your branch". Hub vibe runs turn off Vibe's commit signature (`VIBE_INCLUDE_COMMIT_SIGNATURE=false`).

Agy runs (Google's Antigravity CLI) default to Gemini Helium. `DAMI_AGY_MODEL` or `model` picks another from `agy models`, Claude included; pass the name without its `-low` or `-high` suffix and set `effort`. No worker eval has run on it [untested], so use it when vibe is missing or failed, when the user names agy or Gemini, or for a second opinion from another model family. `agy usage` shows the quota left.

Why mechanical cards and chores go to vibe first: the worker-model eval re-ran on 2026-12-07 with `CONFIGS=vibe` (`evals/results/2026-12-07-worker-model-vibe.md`). DeepSeek V4.1 Flash passed 18/18, the same as Sonnet and Opus, at a median 36 s against Sonnet's 37 s, and $0.00 against Sonnet's $0.21 per card [observed]. Open cards stay on Opus.

Why the Sonnet split falls where it does: three paper cases put each model in the lead's seat, one run per model, so the result is `INCONCLUSIVE` under the file `eval-run.md` in the skill `agent-prose` and reads as a leaning only.

- A packet for a mechanical card plus a one-word status reply: Sonnet matched Opus, in a quarter fewer characters.
- Closing a turn under a standing OK: a tie. Sonnet asked a question the prefs already settled; Opus left the merge decision outside `Needs you`.
- Finish-line on its own run: a tie once invented evidence stopped scoring. Sonnet planned an in-scope fix instead of making it, named no gate and skipped the lenses; Opus claimed checks and screenshots it couldn't have made.

No case ran Sonnet as a scout, checker or chore worker, so that row stays `[untested]`. Move a row only on a new eval run.

Why the worker row splits: the live eval `evals/worker-model/` (2026-12-01) ran six cards three times each, graded by hidden tests. Four were mechanical. Two were harder: a failure buried in a 7,000-line log, and an async pool with four bugs. Sonnet passed 18/18, the same as Opus, at 49% of Opus's cost per card, and finished the async pool in about a quarter of the time [observed]. The cards had clear specs, so the eval can't show where Sonnet stops matching. In the traces, Opus subagents were 63% of 30-day spend [observed]. Open cards stay on Opus until an eval shows otherwise. Unsure which kind a card is: Opus.

## Hub

Plan around these.

| Limit | Value | Consequence |
|---|---|---|
| Active runs | 3, or `DAMI_MAX_PARALLEL` if lower | Caps a wave or race at once. A refusal means wait with `team_run`, not fail |
| Host load | A local run needs 1 GB free and a 1-minute load under 1.5 per core | `Host busy` means wait with `team_run`, not fail. `DAMI_HOST_CHECK=0` turns it off |
| Runs started | 24 per 10 minutes | A loop brake. When hit, stop and tell the user. Never route around it through another level |
| Run reply | Clipped to the last 20,000 characters | End the final message with the report. Long output goes in a file in the worktree |
| Inbox copy of a reply | First 3,500 characters | A report under 3,500 arrives whole. Read anything longer with `team_run` |
| Run timeout | 15 minutes default, 60 max | Set `timeout_minutes` from the card's budget. Split a card that needs more |
| Lease | 15 minutes default, 120 max | Renew on long work |
| Note | 2 KB | Short traps, not docs |

How runs behave:

- A wake that needs no action ends the turn silently.
- Headless agents can't ask the user anything. The packet must hold all they need. A question or a gate comes back in the reply, under `Open` or `Needs OK`.
- `team_ask` with write mode and no isolate edits the shared tree, so claim files with `lease` first.
- A run may not have the hub's tools, because each client registers the server itself. The lead holds a worker's leases and updates `board` for it.
- An isolated worktree starts from the last commit of your tree. Uncommitted work isn't in it, and neither is a branch that hasn't landed. See The wave rule in the skill `crew-lead`. Isolation needs a git repo with a commit.
- A read run starts in your tree, not in a worker's worktree. A checker's packet names the branch, and the folder `team_run` reported.
- A headless worker may leave edits uncommitted `[assumed]`. Its packet says to commit on the branch. Before landing, confirm the branch holds the work, and look in the run's folder if it doesn't.
- `team_run {id, stop: true}` stops a run.
- `host` on `team_ask` runs the agent on a remote machine that `team_host list` shows. It gets your working folder as it is now, uncommitted edits and new files included, on its own worktree there. A write run commits there, and the hub fetches that commit back as the run's branch. Send heavy or long cards there to keep this machine free. A remote run never sees this machine's files outside the repo.
- `team_host {action: remote_control, name, control: start}` runs Claude Remote Control on a host, on this repo's copy there, so the user can drive sessions on it from claude.ai/code or the phone. Starting it needs the user's OK.
- Any MCP client can read the skills through the `skills` tool, even one with no copy of them.

## Host budget

At host or herdr, nothing caps parallel work but you. A 4-core 8 GB machine running three builds at once gets OOM kills.

| Rule | Value |
|---|---|
| Parallel heavy jobs (builds, full test suites, OCR) | max(1, cores / 2) |
| Free memory per worker | 1.5 GB, checked with `free -m` before a dispatch |
| Heavy command | under `timeout` with the card's budget |
| Project lock | `flock -w 600`, never an unbounded `flock` |
| Before a heavy run | commit WIP, so a reboot loses nothing |
| Free disk | 5 GB on the volume holding /tmp, checked with `df -h /tmp` before a dispatch and a heavy run. Below it, remove finished worktrees and caches, then wait |
| Heavy-job memory | 1.5 GB per worker covers edits and tests. A build, VM or QEMU run budgets 3 GB, and an image is never read whole into memory |
| Caches | one shared cargo target and zig cache per host. A private target dir goes when its card lands |

Hub runs start with `OMP_THREAD_LIMIT=1`, `OMP_NUM_THREADS=1`, `MAKEFLAGS=-j2`, `CARGO_TARGET_DIR=~/.cache/dami/cargo-target` and `ZIG_GLOBAL_CACHE_DIR=~/.cache/dami/zig` unless set, and refuse to start under 5 GB free in /tmp (`DAMI_MIN_DISK_GB` changes it). Give host workers the same in their packet.

## Check ladder

Use the first rung available, and record it in the report's `independent` field:

Other-kind `team_ask` → other-kind Herdr workspace → same-kind fresh subagent → solo second pass.

| Rung | `independent` |
|---|---|
| Other-kind `team_ask`, other-kind Herdr workspace | `other-kind` |
| Same-kind fresh subagent, or a same-kind `team_ask` | `same-kind-fresh` |
| Solo second pass | `self` |

Headless forms: `claude -p`, `codex exec` and `vibe -p` are `[observed]` working through the hub. OpenCode is `[untested]`. If a kind fails, drop to the next rung. Outside the hub, check `--help` at use, and pass a short prompt holding only the packet path, so no shell interprets packet text.

## Herdr dispatch

These are the only commands the launcher has proven:

```
git worktree add <path> -b <branch>
herdr workspace create --cwd <path> --label <name>     → result.root_pane.pane_id
herdr agent start <name> --kind <kind> --pane <pane> --timeout 60000 -- <cli args>
herdr agent list                                       → agents[].agent_status, cwd
```

Retry on `agent_pane_busy`. `--kind claude` is observed; other kinds are `[untested]`, so check `herdr agent start --help`. On any Windows `.cmd` shim, go through Node with quoted args, as `damistack.js` does.
