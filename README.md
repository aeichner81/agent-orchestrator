# Agent Relay

Agent Relay is a command-line tool that builds software from a written spec with a team of AI agents: one asks questions, one plans, builders work in parallel, and others test, review and merge, sending work back when it isn't good enough. Plain TypeScript decides who works next, you approve the plan and the result, and a live dashboard shows every handoff.

![Swimlanes showing a rejection loop: the Tester sends a task back, the Builder fixes it and it passes](docs/relay-rejection-loop.png)

## Watch a recorded run

**[Open the replay](https://makers-guild.github.io/agent-orchestrator/)**: the dashboard playing back the real run that built the [delivery forecaster](https://makers-guild.github.io/delivery-forecaster/). Play, pause, change speed, scrub, and click any block. Nothing to install and no key needed.

## How it works

```mermaid
flowchart TD
  S[SPEC.md] --> A[Analyst asks questions] --> P[Planner makes a task graph]
  P --> G1{Gate 1: you approve the plan}
  G1 --> B[Builder, in its own worktree]
  B --> T[Tester] --> R[Reviewer] --> I[Integrate into relay/integration]
  T -- failed --> B
  R -- changes requested --> B
  I -- build or tests fail --> B
  I --> G2{Gate 2: you review the result}
  G2 --> M[You merge it yourself]
```

Tasks whose dependencies are done run in parallel, two at a time by default. After two rejections (the default) a task waits for you: retry with a note, skip it, or stop. Every step is appended to `events.jsonl`, so a run can be resumed, replayed and reported on.

## The agents

| Agent | Job | Cannot | Default model |
|---|---|---|---|
| Analyst | Asks about ambiguities and missing criteria | Edit anything | haiku |
| Planner | Turns spec and answers into tasks | Edit source code | opus |
| Builder | Implements one task, tests first | Edit `SPEC.md`, touch other worktrees, push | sonnet |
| Tester | Checks the task's criteria and runs the tests | Edit non-test files | haiku |
| Reviewer | Reviews the diff against the spec | Edit anything | sonnet |
| Integrator | Resolves a merge conflict, when there is one | Push | sonnet |

The merge and the checks after it are done by Relay's own code.

## Run it yourself

You need Node 20.19 or newer, Git, and [Claude Code](https://code.claude.com/docs) 2.1.328 or later, signed in. Real runs use your own plan's limits. It has been run on Windows; the tests also run on Ubuntu.

```
git clone https://github.com/makers-guild/agent-orchestrator.git
cd agent-orchestrator
npm install
npm run build
npx relay run --demo --repo <an empty folder>
```

The demo uses scripted agents and makes no API calls. For a real run:

```
npx relay run --spec <path to SPEC.md> --repo <path to the project>
npx relay ui --repo <path to the project>
```

Run the second command in another terminal to watch. The project needs:

- a Git repository with no uncommitted changes
- its dependencies already installed (agents can't install packages)
- working test, lint and build commands (`npm test`, `npm run lint`, `npm run build` unless `relay.config.json` says otherwise)
- a spec whose acceptance criteria are list items starting `AC-1`, `AC-2` and so on
- a test runner that ignores `.relay/`, where the worktrees live
- no `.claude/settings.json`, `.claude/settings.local.json` or `.mcp.json`

## Guardrails

These are enforced by tool allow-lists and a hook, not only asked for in prompts.

- Each agent has its own allowed tools.
- Blocked and logged: `git push`, `rm -rf` outside the worktree, piping a download into a shell, editing outside the project, and reading `.env` files.
- Caps per agent call ($3, 40 turns) and per run ($25). At a cap, Relay pauses and asks. Dollar figures are estimates of API cost, not charges on a subscription.
- Relay refuses a project with uncommitted changes, works only on `relay/*` branches, and never merges into your branch or pushes.

**This is not a sandbox.** Relay runs the project's build and test commands on agent-written code, so that code runs on your computer with your permissions. Try it on a project you can afford to lose, and read the diff before you merge.

## Define your own agents

Each agent is a Markdown file in [`agents/`](agents). To change one for a single project, put a file with the same name in that project's `.relay/agents/`:

```markdown
---
name: reviewer
role: reviewer
model: sonnet
allowedTools: [Read, Grep, Glob]
maxTurns: 40
maxBudgetUsd: 3
---

You are the Reviewer. Reject any change that adds a function without a test.
```

All six fields are required, and `name` must match the file name. The body replaces the agent's instructions, so start from the default file. A file with a new name is loaded, but the pipeline only calls the six roles above.

Settings such as `maxParallel`, `maxReviewRounds`, budget caps, stage order and commands go in the project's `relay.config.json`; see [the defaults](relay.config.json).

## Built a delivery forecaster with Relay

Relay built [When Will It Be Done?](https://github.com/makers-guild/delivery-forecaster), a Monte Carlo forecasting web app, from a spec with 30 acceptance criteria. Figures are from the run's report.

| | |
|---|---|
| Size | 19 tasks, all finished |
| Rounds | 11 passed first time; 11 rejections across the other 8, all fixed without a person stepping in |
| Who sent work back | Integration checks 6, Tester 4, Reviewer 1 |
| Cost | $6.38, estimated equivalent API cost, on a Pro subscription |
| Time | 56 minutes, 17 of them before the plan was approved, mostly waiting for answers |
| Tests | 369 passing after the merge, with lint and build |

What the Tester caught that the Builder's own tests had not: wrong CSV row numbers after a blank line, and saved scenarios leaking into share links.

What people did: answered the Analyst's questions, edited the plan at Gate 1 so three components would be mounted in the app, merged the result, and afterwards fixed [one bug by hand](https://github.com/makers-guild/delivery-forecaster/commit/8f76c5f) (new forecasts started on a fixed past date).

## Lessons

- **Run the type check where the code is written.** The Tester runs only the tests, so type errors surfaced at integration. That caused most of the rejections.
- **Passing checks are not a finished product.** The fixed start date passed every test and review. Open the app and use it.
- **Read the plan.** Components can be built and tested yet never appear on screen if no task puts them there.
- **Guard blocks cost effort.** 84 tool calls were blocked in this run. Agents kept trying shell habits, such as here-documents, that the guard can't check.
- **Prompts are not limits.** The Analyst was told to ask at most 5 questions and asked 7; code dropped the extra 2.
- **Not proven:** that this is faster or better than one agent. No comparison was run.
- **Not exercised for real:** the single re-test after a Tester failure that leads to no change (D81) did not trigger in this run.

## How this was built with Claude Code

Relay was written with Claude Code in phases, each planned and approved first, with tests written before code. See [the plan](docs/PLAN.md), [the decisions log](docs/DECISIONS.md), [the spec](specs/001-agent-relay.md) and [the API research](docs/RESEARCH.md).

To work on Relay: `npm test` (no network calls), `npm run lint`, `npm run build`.

## Licence

[MIT](LICENSE)
