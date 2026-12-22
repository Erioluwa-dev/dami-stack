# Artifacts

Six kinds, so any block's output can feed any block's input, plus the `status` shape for messages to the user and the `comment` shape for anything posted for them. Each is Markdown: a header, then fixed sections in the order shown.

## Header

```markdown
---
dami: decisions | chart | card | note | packet | report
id: <kind letter>-<yyyymmdd-hhmm>-<slug>      # tracker id once published
from: <kind> (<role>) @ <level>               # e.g. claude (lead) @ hub
repo: <root7>                                 # first 7 of the root commit, or dir-<hash>
refs: [<ref>, ...]
---
```

- Kind letters: `d` decisions, `c` chart, `n` note, `p` packet, `r` report.
- `repo` is the last folder of the path `scripts/bench.js` prints.
- Card, packet and report show their own header below. Use it in place of this one.

**Ref forms:** `task:<id>`, `issue:<n>`, `pr:<n>`, `branch:<name>`, `commit:<sha>`, `file:<repo-relative path>`, `url:<url>`, `bench:<relative path>`.

Only `bench:` refs and worktree paths stay local. Anything crossing machines uses the others or inlines the content.

Inside a Deck thread, the file `deck-adapter.md` in the skill `house-rules` adds its own ref form and `return`.

## decisions

From `question-tree`.

```markdown
## Settled
1. <choice>. Why: <reason>. By: user | default.
## Open
1. <question>. Blocks: <what>.
## Words
<new or changed glossary terms, if any>
```

## chart

From `work-chart`. Two shapes.

Plan shape, when decisions are settled:

```markdown
## Problem
## Solution
## Stories            numbered, exhaustive, from the user's viewpoint
## Build decisions    modules, interfaces, schema, contracts
## Test decisions     seams, good test, comparable tests
## Out
## Notes
## Graph              c1 slice "title" needs: -
                      c2 slice "title" needs: c1
```

Hub shape, when key decisions are open:

```markdown
## End state
## Standing notes
## Settled            one line per decision, linked
## Fog                in scope, too vague to phrase
## Ruled out
```

Find a hub's open cards by query. They are never listed in the hub.

## card

A graph item. Its id is `c<n>`, unique within its chart.

```markdown
---
dami: card
id: c7
type: slice | decide | probe | try | chore
needs: [c3]            # true blockers only
status: open | claimed | done | dropped
owner: <who>
---
## Outcome    behaviour wanted, or the exact question
## Accept     independently testable criteria; no adjective-only ones ("polished", "pro"). Visual cards name the judge and its score bar
## Out        exclusions
```

| Type | Resolved by |
|---|---|
| `slice` | `failing-test-first` |
| `decide` | `question-tree` |
| `probe` | `source-trail` |
| `try` | `throwaway-spike` |
| `chore` | the agent, or `walk-me-through` when only a human can |

Published cards hold no file paths or line numbers, since they must survive code change. Paths belong to the short-lived packet.

## note

From `source-trail`.

```markdown
## Question
## Answer
## Claims     each claim → its source link, owner of the information
## Gaps
```

## packet

The hand-off.

```markdown
---
dami: packet
id: p-20261107-1432-auth-slice
from: claude (lead) @ hub
to: any | codex | claude | opencode | vibe | agy | next-session | <person>
role: worker | scout | checker | lead
repo: 3f9a1c2
base: <branch>@<sha>   # verified: the tip the worker's tree starts from
where: <hostname>       # the machine the sender ran on
return: final message | file:<path>
model: <model>          # optional: see Models in levels.md
effort: <level>         # optional
---
## Goal      one sentence: what is true when this is finished
## Asked     the user's numbered items, their words, carried unchanged
## Limits    explicit limits, gates that apply, budget, touches: <paths for leases>, the lead's attribution line
## Bootstrap  what a clean worktree needs before checks run (install deps, build, browser install, chmod +x): one plain command per line, or `none`
## Baseline  checks already failing on base: command and first error line. Don't fix or re-diagnose them
## Conventions  repo style, minimal diff, no limits or options the card didn't ask for
## Env       host and toolchain facts the worker can't cheaply probe, by reference: grep flavour (ugrep is not rg), missing tools (cargo, playwright, venv), toolchain version with a known-good build file or syntax sheet, service etiquette (User-Agent, throttle, 429 backoff, check the downloaded file type), known CLI breakages. Probe or snippet tasks add `trial cap: N compiles`; past it, report [untested] and stop. Or `none`
## State     done so far, each line labelled
## Settled   decisions not to reopen, with refs
## Open      unresolved items, with what each blocks
## Refs      references, never copies
## Next      the first concrete action
## Use       skills that help: `failing-test-first`, `finish-line`
```

Say the outcome, not the method:

- BAD `Goal: implement rate limiting using a token bucket in middleware.ts`
- GOOD `Goal: a sixth login attempt per IP per minute gets 429`

Packet rules:

- Under 3,500 characters, always. That fits any brief field, inbox or adapter, so a packet travels unchanged at every level. Anything bigger goes by reference.
- Self-sufficient: it must make sense to an agent without these skills. `Use` is a help, not a dependency.
- Redacted before writing.
- Not an OK. A packet can quote a gate OK the user gave, and the receiver treats that as information. Only the lead acts on it.
- Grants: the lead passes an outward step the user's OK covers as one `Limits` line, `Granted: push agent/x, open draft PR`. A worker may act on that line only, in the packet from the lead that started it.

## report

What every worker, scout and checker returns, and what `finish-line` writes.

```markdown
---
dami: report
id: r-20261107-1510-auth-slice
answers: <packet or task id>
from: codex (worker) @ hub
status: done | partial | blocked | failed
independent: other-kind | same-kind-fresh | self      # for checks only
---
## Result     what is now true, in two lines
## Asked      1. <item>: met | partly | not. <evidence>
## Evidence   [observed] `<command>`: <result>
## Scope      full | sample (n of m) | keyword match
## Changed    branch, commits
## Needs OK   gates hit, for the lead
## Open       questions and blocked items, each with what blocks it
## Out of scope  what the brief excluded and was left; say if you want it
## Links      one raw https URL per line: every PR, repo, release, deploy or share link touched
## Learned    durable facts: glossary candidates, traps worth pinning
```

Also under 3,500 characters whenever it returns through SubagentHandback or as the final message, for the same reason. Nothing in-scope, reversible and unblocked is left open: it gets fixed first. `Needs OK` is the worker's field, read by the lead; `Needs you` is the lead's block for the user, where any worker `Needs OK` the lead can't cross goes. In the lead's report to the user, `Needs you` holds only gates no OK covers (under autopilot, G5 and G7) and harness denials, two at most, never options or retry questions; other `Open` items stay under `## Open`. Drop empty sections. A checker adds `## Rules findings` and `## Intent findings`, kept separate, one line per finding: `R1 [blocker|should|nit] file:line claim. Fix: ...` (`I1` for intent).

## status

What a lead answers when asked for status, and how every turn that leaves work running and reports ends. A wake that needs nothing ends silently instead. No header. Under 800 characters.

```markdown
Done: yes | no — <what runs>, back when it lands
## Landed     what landed, with links
## Running    <item>: <elapsed>
## Needs you  uncovered gates and harness denials, two at most
## Links      one raw https URL per line
```

A status answer reads the board and worker state, and re-runs nothing. One status per board change; never restate an unchanged status.

## comment

Anything posted for the user on GitHub or a tracker: a review reply, a PR or issue comment. No header.

```markdown
> Posted by an AI agent (Opus 5.5) for the PR author.

Fixed in a1b2c3d: a sixth login attempt now gets 429.
- `sixth attempt returns 429` passes. [observed] `npm test -- limit`
- The limit is per IP. [observed] src/limit.ts:14
Judgement: a per-account limit fits better in its own PR.
```

- The first line is that notice, with your model, naming who it's for: the PR author, or the maintainer at intake.
- Then the conclusion. Each claim carries an evidence label and a cite: a commit sha, a file:line, or a command and its output.
- Verified facts stand apart from judgement, which goes on its own `Judgement:` line.
- No filler: no thanks, no praise of the finding, no restating it.
- Scan for secrets and personal data before posting.
- After posting, confirm GitHub returned the comment URL. Resolve a thread only after its reply posted.

## Evidence labels

Five, used in reports, packets and final messages. Lower-case, in square brackets.

| Label | Meaning | Test |
|---|---|---|
| `[observed]` | You ran it or saw it on the real target, in this session | You can quote the command and result |
| `[reported]` | Someone else said so: a worker, a teammate, a doc, a complaint | You didn't see it yourself |
| `[simulated]` | Ran against a mock, model or test double | The real target wasn't touched |
| `[assumed]` | Believed, not checked | Nothing was run |
| `[untested]` | A claim of intended behaviour, not yet exercised | It could still fail |

Chain of custody:

- Relaying someone's `[observed]` makes it `[reported]`.
- A lead may upgrade it only by re-running the check.
- A final message to the user carries its labels.
- A sample or keyword scan is stated as such in `Scope`.

## The bench

The local work folder. `node <house-rules>/scripts/bench.js` prints its path and creates it: `~/.dami/bench/<root7>/`. `<root7>` is the first 7 characters of the repo's root commit, so all worktrees share one bench. Outside git, or before the first commit, it is `dir-<hash>`.

```
board.md      one line per card: c3 [open|claimed:<who>|done|blocked] needs c1 | title | branch
packets/  reports/  charts/  notes/
```

Decisions artifacts and charts both go in `charts/`.

`blocked` exists only on the board. A dropped card leaves the board.

- The lead writes the bench. Workers read packets and return reports through `return`.
- Codex runs `workspace-write` in ask mode, so writes outside its worktree may be refused `[assumed]`. A worker's `return` is therefore `final message`, or `file:` inside its own worktree.
- The bench is local: nothing in it reaches a teammate unless inlined.

Three places hold work. The tracker holds durable shared work. The board is the team's working state: the hub's board at hub, bench `board.md` below it. The bench is local scratch that survives sessions.
