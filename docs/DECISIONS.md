# Decisions log

| # | Date | Decision | Status | Notes |
|---|---|---|---|---|
| D1 | 2026-11-22 | Default runner is ClaudeCodeRunner (headless `claude -p`, Pro subscription). AgentSdkRunner is also built but opt-in only | Agreed | Operator wants to avoid per-token billing. Pro has no included API credits. See RESEARCH §1. |
| D2 | 2026-11-22 | One git worktree per task (`relay/task-<id>`) | Agreed | Clean per-task diffs and simpler resume, at the cost of per-task setup time |
| D3 | 2026-11-22 | Models: Planner opus. Analyst and Tester haiku. Builder, Reviewer and Integrator sonnet | Agreed | Set in agent frontmatter, can be overridden per target |
| D4 | 2026-11-22 | Runs natively on Windows (PowerShell). CI on Ubuntu | Agreed | Node-based guard hook. Path normalisation tested |
| D5 | 2026-11-22 | Caps: $3 per call, $25 per run (estimated), 40 turns per call. Analyst asks at most 5 questions | Agreed | On headless these are equivalent API cost, not real spend |
| D6 | 2026-11-21 | Guard is a pure function shared by both runners (in-process for the SDK, Node hook script for the CLI) | Proposed | One implementation, one set of tests |
| D7 | 2026-11-22 | On a `rate_limit` from the Pro plan, pause at a safe point and resume later | Proposed | `maxParallel: 1` is the fallback if limits bite |
| D8 | 2026-11-22 | `specs/001-agent-relay.md` is the formal spec and the source of truth for US, AC and NFR IDs. `SPEC.md` is kept as the original brief | Agreed | Matches the house spec format (portfolio guide 04). Conflicts between the two files go to the owner. |
| D9 | 2026-11-23 | Planner still invalid after 2 retries: stop before Gate 1 and show the validation errors (spec Q1) | Agreed | Nothing is built |
| D10 | 2026-11-23 | Needs human options: retry with an operator note (resets rounds once), skip the task, or stop the run (Q2) | Agreed | |
| D11 | 2026-11-23 | Tasks depending on a Needs-human task stay blocked and are listed at Gate 2 (Q3) | Agreed | |
| D12 | 2026-11-23 | `maxParallel` limits tasks in progress at once, across Builders, Testers and Reviewers (Q4) | Agreed | Satisfies AC-3 |
| D13 | 2026-11-23 | Integrator may edit only conflicting sections, and only if the full suite then passes; otherwise the task goes back to its Builder (Q5) | Agreed | |
| D14 | 2026-11-23 | Analyst finds no ambiguities: no questions, empty `answers.md`, go straight to planning (Q6) | Agreed | |
| D15 | 2026-11-28 | "Edit and re-run" at Gate 1 is a **reload** option: the operator edits `.relay/plan/tasks.json` while the prompt waits, and Relay re-validates it (Q7) | Agreed | AC-13. An invalid edit stays at the gate and uses no Planner retry |
| D16 | 2026-11-28 | `stageOrder` covers only the per-task stages. Default `build, test, review, integrate`. `build` first, `integrate` last, `test` and `review` can be swapped or left out (Q8) | Agreed | AC-31 |
| D17 | 2026-11-28 | Event types added to the NFR-3 list: `agent_finished`, `task_status`, `plan_accepted`, `run_paused`, `run_resumed` (Q9) | Agreed | Needed to rebuild state from events alone |
| D18 | 2026-11-28 | A target spec must define criteria as list items starting `AC-n`. If there are none, the run stops with a clear error (Q10) | Agreed | |
| D19 | 2026-11-28 | Tester failures and Reviewer rejections share one round counter. Rounds = 1 + rejections | Agreed | With `maxReviewRounds: 2` the third rejection means Needs human |
| D20 | 2026-11-28 | Needs human: retry with a note is offered once per task and resets the counter. A waiting prompt doesn't block other tasks. A skipped task stays in Needs human, marked skipped | Agreed | Reading of D10 |
| D21 | 2026-11-28 | Analyst questions beyond the limit are dropped, and the drop is logged | Agreed | |
| D22 | 2026-11-28 | A `dependsOn` that names an unknown task ID fails validation. Unknown AC references are not rejected | Agreed | Without it the scheduler could never finish |
| D23 | 2026-11-28 | Phase 1 budget: total the costs, start no new call at the run cap, let active calls finish, record `run_paused`. The continue, raise or stop prompt is Phase 3 | Agreed | NFR-2. Groundwork for AC-24 |
| D24 | 2026-11-28 | Phase 1 Integrate is scripted to succeed (no git). A failed integrate result raises an error until Phase 4. Gate 2 records the decision and merges nothing until Phase 3 | Agreed | AC-19, AC-20 |
| D25 | 2026-11-28 | The agent-definition loader (AC-30) is built in Phase 1 and connected to the real runner in Phase 2. The CLAUDE.md prompt line (AC-32) is Phase 2 | Agreed | |
| D26 | 2026-11-28 | `--repo` defaults to the current folder. Without `--demo`, `relay run` exits until Phase 2 | Agreed | |
| D27 | 2026-11-28 | The engine is `reduce(state, event)` plus `decide(state) -> commands` | Agreed | Resume uses the same path as a normal run |
| D28 | 2026-11-28 | A failed agent call (the runner throws, or returns the wrong kind of result) ends the run as `failed`. A failed run can't be resumed. A failed operator prompt, such as Ctrl+C, leaves the run resumable | Agreed | The spec doesn't say. Revisit before Phase 2, where real agent calls can fail for passing reasons |
| D29 | 2026-11-28 | Task IDs may contain only letters, digits, `_` and `-` | Agreed | They become branch names (`relay/task-<id>`). Part of the task-graph schema (AC-12) |
| D30 | 2026-11-28 | An agent file's `name` must match its file name. Unknown keys in agent frontmatter and `relay.config.json` are rejected | Agreed | Makes overriding by file unambiguous (AC-30) and catches typos (AC-31) |
| D31 | 2026-11-28 | Vitest 4.1, Vite 7, TypeScript 5.9, ESLint 10. Minimum Node 20.19 | Agreed | Vitest 5 needs Node 22, and typescript-eslint doesn't support TypeScript 7 yet. npm 11.5.1 crashes resolving these without a lockfile, so the lockfile was created with `npx npm@11.21.3 install` |
| D44 | 2026-11-29 | Blocks are read from the CLI's output stream. The hook writes no block log of its own, which the approved plan had mentioned | Agreed | RESEARCH section 12 shows the stream and `permission_denials` hold every block, so there is no extra file to protect |
| D45 | 2026-11-29 | Each Relay commit carries `Relay-Call: <run-id> <call-id>`. If a Builder changes nothing but that commit exists, the call counts as done | Agreed | Without this, a run killed between the commit and `agent_finished` could never resume (D39) |
| D46 | 2026-11-29 | Ctrl+C stops the agents and records nothing. The log stays as it was, and `resume` continues | Agreed | `run_paused` is only for the budget, a failed call or a usage limit |
| D47 | 2026-11-29 | Relay needs Claude Code 2.1.328 or later, the version the guard was checked on | Agreed | An older CLI might ignore `onFailure`, and the hook would then fail open |
| D48 | 2026-11-29 | Besides the Git Bash path, `CLAUDE_CONFIG_DIR` is also kept in the agent environment (adds to D41) | Agreed | It says where the operator's sign-in is |
| D49 | 2026-11-29 | Agents get no bare `Read`, `Write`, `Edit` or `Bash` allow rule | Agreed | A bare rule reaches outside the repo. Reads inside it need no rule in `dontAsk` mode |
