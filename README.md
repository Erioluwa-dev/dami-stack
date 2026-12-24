# dami stack

Damilare's work protocol for coding agents, as a Claude Code plugin and a set of skills Codex and OpenCode can read too.

It isn't a shelf of separate skills. Each block takes and gives a typed artifact, so any output can feed any input, and the same block runs with the dami hub, host subagents, Herdr or alone. They share one gate list and one finish check rather than restating them.

![A real Claude Code session asking Codex through the dami hub](docs/media/hub.gif)

*A real Claude Code session asking Codex through the dami hub, sped up. Claude checks the file itself before passing Codex's answer on.*

## Quick start

**1. Install the plugin in Claude Code.**

```bash
claude plugin marketplace add dev-dami/dami-stack
```

```bash
claude plugin install dami@dami-stack
```

**2. Add the `damistack` command.**

```bash
git clone https://github.com/dev-dami/dami-stack.git
```

```bash
cd dami-stack && npm link
```

**3. Share the skills and the hub with Codex, OpenCode and Vibe.** This also lets Codex use the hub in headless runs.

```bash
damistack link
```

**4. Check that everything is found.**

```bash
damistack status
```

![damistack status](docs/media/status.png)

**5. Start a new Claude Code session and type `/dami:help`.**

![/dami:help in Claude Code](docs/media/help.png)

**6. Work as usual.** Skills fire on their own when the work calls for them. Here, a flaky test brings in `root-cause-hunt` without being asked:

![A skill firing on its own](docs/media/proactive.png)

**7. Ask another agent.** Tell Claude to ask Codex, OpenCode or Mistral Vibe through the hub, as in the recording above. `damistack team` shows who is working and what ran:

```bash
damistack team
```

![damistack team](docs/media/team.png)

**8. Optional: connect your VPS.** This walks you through Tailscale, a key, and Claude Code on the server. After that, agents can hand it work and you can drive it with Remote Control:

```bash
damistack connect vps
```

Every image here is a capture of a real session, made with the scripts in `scripts/capture`.

## The idea

**Blocks.** A block is a skill. Each does one job and fires on the state of the work, whether or not anyone named it. They live in 7 sets, listed below.

**Artifacts.** Blocks pass six kinds of Markdown file: `decisions`, `chart`, `card`, `note`, `packet`, `report`. A header says what each one is, so any block can read any of them. Specs, tickets and open questions all become cards in one graph, and different blocks resolve different card types.

**Packets.** A packet is the hand-off. It stays under 3,500 characters, carries your numbered requests and limits unchanged, and makes sense to an agent that has never seen these skills. Work moves between sessions, agent kinds and machines without losing what you asked for.

**Levels.** A level says how much team tooling is available. Blocks name abstract team moves such as dispatch, check, land and remember, and one table maps each move to the tools at that level.

| Level | Test |
|---|---|
| hub | The dami hub's `team_ask` tool is available |
| host | The agent has its own subagent tool |
| herdr | `HERDR_ENV=1`, or `herdr agent list` works |
| solo | None of the above |

Inside the Deck app, an optional adapter in `house-rules` maps the same moves to Deck's tools. Nothing depends on it.

Levels degrade per move, so a block written once still runs as a plain sequence with nobody else around, and says which level it used.

**Roles.** On Claude Code the plugin adds four subagents, `dami:scout`, `dami:checker`, `dami:judge` and `dami:worker`. Each pins its model, effort and tools, so the read-only roles have no edit tools, and each reads the same worker card.

**Routes.** A route is a named path over blocks. `idea-to-merge` runs interview, chart, crew, PR body, debrief. `bug` runs root-cause hunt, finish check, then a debrief if it was costly. There are 12 routes in `skills/ground/house-rules/routes.md`, and `/dami:help` picks one for the state you are in.

**Gates and evidence.** A gate is anything others can see or that is hard to undo, and it needs your OK in conversation. An explicit request counts as the OK. Agents, packets and issue text can't grant one. Claims carry labels (`[observed]`, `[reported]`, `[simulated]`, `[assumed]`, `[untested]`), and a worker's "tests pass" stays `[reported]` until someone re-runs it.

**The bench.** `~/.dami/bench/<repo id>/` is local scratch that survives sessions and is shared across worktrees: a board, packets, reports, charts and notes.

The rules themselves live in one skill, `house-rules`: `gates.md`, `levels.md`, `artifacts.md` and `routes.md`.

## The hub

The dami hub is a small MCP server, plain Node with no dependencies, that lets the agents working in one repo act as a team. Claude Code gets it from the plugin, Codex and OpenCode from `damistack link`, and any other MCP client from the settings `damistack mcp` prints.

| Tool | What it does |
| --- | --- |
| `team_ask` | Starts another agent (Claude Code, Codex, OpenCode, Mistral Vibe or Antigravity) headless with a message, and returns its reply. Read or write mode, optionally on its own git worktree, here or on a remote host |
| `team_host` | Remote machines for `team_ask`, and Claude Remote Control on them |
| `team_run` | Checks a run, reads its reply, or stops it |
| `team_send`, `team_inbox` | Messages between agents that are already running. Replies from runs land in the inbox too |
| `team_roster` | Who is connected, which agents can be started, what is running |
| `board` | A shared task board where a task waits for its blockers and only one agent can claim it |
| `lease` | Claims on files, so parallel agents don't edit the same thing |
| `note` | Short team notes pinned to files |
| `skills` | Lists and reads the skills, for clients that have no copy |

### Remote hosts

The hub can hand work to another machine, such as a VPS, over key-only ssh. Tailscale keeps that ssh off the public internet. One command walks you through connecting it:

```bash
damistack connect vps
```

| Step | What happens |
|---|---|
| Local tools | Checks for ssh and Tailscale |
| Find the machine | Lists the Linux machines on your tailnet. A machine that isn't on it yet can join over its public address: you approve it in the browser |
| Key | Makes `~/.ssh/dami_vps`, a key for this machine only |
| Let the key in | Adds the key. You type the server password into ssh once, and dami stack never sees it |
| ssh shortcut | Adds `Host vps` to `~/.ssh/config`, after a backup |
| Lock it down | Offers to turn password login off, and tells you if the firewall still lets ssh in from the internet |
| Claude Code there | Installs it with the official installer and signs it in, if needed |
| Join the hub | Registers the host, and can start Remote Control |

Every step checks first and skips what is already done, so it is safe to run again. Nothing changes on either machine without a yes. In Claude Code, `/dami:connect` does the same: the agent does what it can and hands you this command for the steps that need you.

If key-only ssh already works, `damistack host add vps` registers the machine without the walk-through.

After that, `team_ask` with `host: "vps"` runs the agent there. Your working folder goes up with git, uncommitted edits and new files included, minus what `.gitignore` leaves out. The agent works on its own worktree in `~/dami` on the host. In write mode its commit comes back here as a branch such as `dami/vps-r3`, and your own tree and index are never touched. The remote worktree is removed when the run ends.

Set `DAMI_QUEUE=1` to queue local runs when the machine is busy; `DAMI_QUEUE_MINUTES` sets the queue deadline (default 15). `footprint` is optional: when it is on the PATH it decides when there is room for the next run, and `DAMI_FOOTPRINT=0` ignores it. Without it the built-in memory and load check decides.

Remote Control on the host lets you drive sessions there from claude.ai/code or the Claude app:

```bash
damistack host rc vps start
```

It runs in tmux on the host, in this repo's copy there, and starts each session on its own worktree. `status` and `stop` do what they say. Agents can do the same with `team_host`.

The hub keeps state per repo in `~/.dami/hub`, shared by every worktree. Runs keep going if the agent that asked exits, and the reply waits in its inbox. Two brakes stop agents from starting each other in a loop: at most 3 runs at once, and 24 in ten minutes. A headless agent can't ask you anything, so it reports what it needs instead. `damistack team` shows the current agents, runs, board and claimed files.

## Hooks

The Claude Code plugin adds hooks that make a few prose rules mechanical. Each is plain Node, finishes within 10 seconds, and lets the session carry on if anything goes wrong.

| Hook | When | What it does |
|---|---|---|
| `session-context.js` | Session start | Injects the routing map, your prefs, this machine's name, and a `git restore` line when a WIP checkpoint holds work the tree lost |
| `wait-guard.js` | Before Bash | Refuses a call that would block for more than 4 minutes, so the prompt cache stays warm |
| `safe-ops-guard.js` | Before Bash | Refuses `pkill -f`/`pgrep -f`/`killall` (they match the agent's own shell), `IS_SANDBOX=` and `--dangerously-skip-permissions`, a kill chained to other commands, writes to host-global paths such as `/etc` or `/chk`, and `rm -r` on an unquoted variable. Rules: `safe-ops.md` in `house-rules`. `DAMI_SAFE_OPS=0` turns it off |
| `show-guard.js` | Before an artifact tool | When your prefs have a `show:` line, refuses publishing a host artifact and names your share command. Reading, opening and deleting still work |
| `stop-check.js` | Stop | Asks once for the status shape when work still runs and the message has no `Done:` line, and for raw URLs when a GitHub link hides behind markdown text. `DAMI_STOP_CHECK=0` turns it off |
| `checkpoint.js` | Stop, compaction, session end | Saves uncommitted work, new files included, as a commit under `refs/dami/wip/<branch>`. The worktree, the index and the branch are untouched, and nothing is pushed |

Codex and OpenCode have no such hooks, so the prose rules still apply there.

### Permissions for unattended work

Claude Code refuses `bypassPermissions` when it runs as root, so on a root host it falls back to asking the auto-mode classifier about every `gh pr comment`, `kill` or test run. What works there is auto mode plus an allowlist. `damistack permissions` prints the stack's list (`docs/permissions.json`), and `damistack permissions --apply` merges it into `permissions.allow` in `~/.claude/settings.json` without duplicates. Set `"defaultMode": "auto"` there as well. Headless hub runs get the same list as `--allowedTools`, and start in auto mode on root hosts (`DAMI_CLAUDE_PERMISSION_MODE` overrides).

## Install

### Plugin

```bash
claude plugin marketplace add dev-dami/dami-stack
```

```bash
claude plugin install dami@dami-stack
```

Inside Claude Code the same steps are `/plugin marketplace add dev-dami/dami-stack` and `/plugin install dami@dami-stack`. Start a new session, then run `/dami:help`.

To pick up a new version, run `claude plugin marketplace update dami-stack` and then `claude plugin update dami@dami-stack`.

### The `damistack` command

The plugin doesn't put `damistack` on your PATH. Clone the repo and link it:

```
git clone https://github.com/dev-dami/dami-stack.git
cd dami-stack
npm link
```

### Codex and OpenCode

They read the skills from `~/.agents/skills` and join the hub as an MCP server. `damistack link` does both, and leaves anything that isn't ours alone. The hub hands them the routing map when they connect, and the line in your `AGENTS.md` makes sure they read it.

### Mistral Vibe: the cheap sub-agents

`team_ask {to: "vibe"}` starts [Mistral Vibe](https://github.com/mistralai/mistral-vibe) headless on DeepSeek V4.1 Flash (`deepseek-v4-1-flash-1017`, hosted by Mistral, 1M context). The routing in `house-rules` sends mechanical cards, scouting, checks and chores there first, and falls back to Sonnet when a card needs Claude-only tools or a vibe run fails.

- Read mode enables only `read_file`, `grep`, `web_fetch` and `web_search`, so it can't write or run commands. Write mode runs `--auto-approve`, best with `isolate: true` so the run gets its own worktree.
- `effort` maps to `--thinking`. `model`, or `DAMI_VIBE_MODEL` for every run, picks another Vibe model alias.
- Install Vibe and run `vibe --setup` once. The hub finds `vibe` on PATH, or at `DAMI_CLI_VIBE`.
- `damistack link` registers the hub in Vibe too, so vibe write workers can use `board`, `lease` and `skills`. Read runs get no hub tools: Vibe's read allowlist can't name MCP tools, and read runs take no leases. Vibe starts MCP servers without its own env, so the entry sets `DAMI_KIND=vibe`. On Linux the hub reads the run id from the vibe process itself; elsewhere it matches the one live run in that folder.
- Hub runs set `VIBE_INCLUDE_COMMIT_SIGNATURE=false`, so worker commits carry no "Generated by Mistral Vibe" line.

### Antigravity: Gemini workers

`team_ask {to: "agy"}` starts Google's Antigravity CLI headless on Gemini Helium. `model`, or `DAMI_AGY_MODEL` for every run, picks another from `agy models`, and `effort` maps to `--effort`.

- Each run gets its own permission rules through `--settings`, so your saved agy settings stay as they are. Read mode refuses file writes and allows only look-only commands. Write mode allows edits in the folder, git without push, and common build and test tools.
- agy ends a run when it tries a command with no rule. The hub reports that run as failed. The lists are `AGY_READ` and `AGY_WRITE` in `mcp/agents.js`.
- Install agy and sign in once with `agy login`. The hub finds `agy` on PATH, or at `DAMI_CLI_AGY`. `damistack link` registers the hub in it.

## Commands

All 19 are one word, under the plugin's `/dami:` prefix. Skills always contain a hyphen, so the two can't collide.

| Command | Goes to | For |
|---|---|---|
| `/dami:help` | `house-rules` | What exists, and what fits now |
| `/dami:settle` | `question-tree` | Interview on a plan |
| `/dami:dig` | `source-trail` | Cited investigation |
| `/dami:spike` | `throwaway-spike` | Throwaway experiment |
| `/dami:chart` | `work-chart` | Chart and slice |
| `/dami:build` | route `one-card` | Build one card |
| `/dami:crew` | `crew-lead` | Run a chart with a team |
| `/dami:goal` | `crew-lead`, `standing-goal.md` | Agree and pursue a long goal |
| `/dami:fix` | `root-cause-hunt` | Hard bug |
| `/dami:check` | `finish-line` | Verify the current work |
| `/dami:ship` | `finish-line` > `merge-case` | Check, then draft the PR |
| `/dami:land` | `finish-line` > `merge-case` > `follow-through.md` | Check, open the PR, drive it to merge-ready. End with the word `merge` to also merge |
| `/dami:watch` | `merge-case`, `follow-through.md` | Watch an open PR until merge-ready |
| `/dami:break` | `finish-line`, `break-lens.md` | Try to break the change; only findings a run proves count |
| `/dami:catchup` | none, read-only | What changed since your last message, and what waits on you |
| `/dami:pass` | `baton-pass` | Hand work on |
| `/dami:debrief` | `after-action` | Session review |
| `/dami:learn` | `purposeful-tutor` | Tutoring |
| `/dami:connect` | `host-connect` | Connect a VPS so agents can run there |

The other blocks fire on their own, or through `/dami:help`.

## Skills

### ground: reference layers

| Skill | Job |
|---|---|
| `house-rules` | Hold the shared rules and find the right route |
| `shared-words` | Keep one vocabulary and record why costly choices were made |
| `module-depth` | Give code a shape where callers learn little and changes land in one place |
| `agent-prose` | Make any document an agent reads smaller and more reliable |

### settle: decide what to do

| Skill | Job |
|---|---|
| `question-tree` | Get decisions out of the head of whoever holds them |
| `source-trail` | Establish a fact from whoever owns it, with every claim traced home |
| `throwaway-spike` | Answer one design question with cheap running code |
| `work-chart` | Turn agreement or open fog into one durable graph of cards |
| `intake-desk` | Move inbound reports and requests to one clear outcome each |

### make: change code

| Skill | Job |
|---|---|
| `failing-test-first` | Change behaviour through thin red-green steps at public seams |
| `root-cause-hunt` | Replace guesses with evidence until the confirmed cause is fixed |

### crew: run the team

| Skill | Job |
|---|---|
| `crew-lead` | Own a graph or goal and get it finished by a team |
| `baton-pass` | Move work to the next session, agent, tool or person with the least loss |

### prove: decide it is done

| Skill | Job |
|---|---|
| `finish-line` | Decide whether work is really done |
| `merge-case` | Let a reviewer grasp a change and judge merge risk in seconds |

### tend: the environment

| Skill | Job |
|---|---|
| `repo-fitting` | Fit a repo with one thing it needs, and prove it works |
| `after-action` | Turn session failures into lasting changes to the agent's surroundings |
| `walk-me-through` | Script the steps only a person can do |
| `automation-blueprint` | Specify repeated work well enough to delegate |
| `host-connect` | Connect a VPS or other machine so the hub can hand it runs |

### craft: people-facing work

| Skill | Job |
|---|---|
| `article-workshop` | Turn raw thought into a finished article |
| `purposeful-tutor` | Teach a topic durably, with the working folder as memory |

## damistack

An optional launcher that opens Claude Code with dami stack, inside Herdr when Herdr is installed. It loads the plugin by path unless you have already installed it.

```
damistack              Open dami stack in this folder
damistack <folder>     Open dami stack in that folder
damistack status       Check Claude Code, Herdr, Codex, OpenCode and Vibe
damistack team         See this repo's agents, runs, board and claimed files
damistack link         Share the skills and hub with Codex, OpenCode and Vibe
damistack wait [ids] [--any|--all] [--timeout S]
                       Block until hub runs finish, one line each. Default: all running runs, 240 s
damistack mcp          Print hub settings for any other MCP client
damistack permissions [--apply]   Show the allowlist for unattended work; --apply adds it to ~/.claude/settings.json
damistack connect [name]              Walk through connecting a VPS: Tailscale, key, Claude Code
damistack host add <name> [ssh]       Let the hub run agents on a remote machine
damistack host rc <name> [start|status|stop]
                       Claude Remote Control on that machine, for this repo
damistack help         Show this help
damistack --version    Show the version
```

It uses your normal Herdr session. Set `DAMISTACK_SESSION` to use another.

`damistack status` shows which agent kinds a run can start.

`damistack link` points `~/.agents/skills/<skill>` at each skill folder, with directory junctions on Windows, so no admin rights are needed. It never overwrites anything. A name already taken by something that isn't ours is skipped and reported. It is optional: leave it alone if you place skills there another way.

## Working on the stack

`npm test` runs `bin/check-stack.js`, which checks names, descriptions, the plugin list, reference forms, gate lines and the role agents' models and tools. It also caps the always-on text, every skill, command and agent description added up, and prints the total.

`evals/` holds paper cases for showing that a rewrite or a model swap kept the stack's behaviour, how to re-run them on two models, and past results. See `evals/README.md`.

`evals/worker-model/` is a live eval. It runs real coding cards headless and grades them with hidden tests, to compare worker models on pass rate and cost.

`scripts/trace-levers/levers.py` reads an ai-traces DuckDB (`~/.ai-traces/traces.duckdb`) and ranks where tokens go: subagent model mix, contexts past 200k, cache rewrites after long waits, big tool outputs, re-reads.

`profile/` holds the owner's personal rule files: `CLAUDE.md` for Claude Code and `AGENTS.md` for Codex, OpenCode and Pi. `profile/install.sh` copies them into place on a machine and backs up any file it replaces.

## Credits

Designed and written for Damilare Osibanjo. Inspired by [Matt Pocock's skills](https://github.com/mattpocock/skills).

`pr-watch.js` and `follow-through.md` in `merge-case` closely adapt the design of the babysit-pr skill and its pr-wait script from [tstack](https://github.com/t3dotgg/tstack) (MIT, (c) 2026 Theo Browne).

`break-lens.md` in `finish-line` and the `/dami:catchup` command closely adapt the interrogate, blast-radius and ketchup skills from [pstack](https://github.com/cursor/plugins/tree/main/pstack) (MIT, (c) 2026 Lauren Tan).

Deep modules come from John Ousterhout, seams from Michael Feathers, red-green testing from Kent Beck, code smells from Martin Fowler, tracer bullets from Hunt and Thomas, and decision records from Michael Nygard.
