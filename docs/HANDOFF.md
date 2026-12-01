# Handoff: status as of 2026-12-01

This note lets a new session continue from where the last one stopped.

## Where things are
- Phases 1 and 2 are merged into `main` (pull requests #1 and #2). CI passed on both.
- **Phase 3 is built** on the local `phase-3` branch. One commit is made (the rebuilt Phase 2 records, `577d7db`). **The Phase 3 work itself is not committed or pushed.**
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D1-D57 agreed), spec revision 4 (Q1-Q20). The Phase 2 records were first lost and were rebuilt on 2026-12-01 from the plan and the owner's answers.

## What Phase 3 added
- A real run is now a **full run** by default: each task is built, tested and reviewed in turn on `relay/integration`, then Gate 2. `relay run --first-task` keeps the Phase 2 one-task trial (D57).
- **Tester** (D54): may change only files matching `testPaths` (new config, default `test/**`, `tests/**`, `**/__tests__/**`, `**/*.test.*`, `**/*.spec.*`) and run only the test command. Enforced by allow rules and by the guard hook. The engine commits its tests.
- **Reviewer** (D55): read-only, no shell. Relay puts the task's diff in its prompt (cut at 50,000 characters, with a note).
- **Budget prompt** (AC-24, D56): a run cap or a call cap (dollars or turns) pauses the run and the operator picks continue, raise or stop. `run_resumed` records the raise. `relay resume` asks the same question.
- **Gate 2** (AC-20 as amended, D50): per-task tests and diff stat, then the merge command. **Relay never merges or pushes.**
- Integrate stage skipped in real runs until Phase 4 (D51). `REPORT.md` shows the merge command and each task's last test result.
- `GitWorkspace.diffFor`, which runs no external diff or text-conversion program.

## Verified
- Windows (Node 24.5): `npm test` (666 tests, both groups), lint and build.
- Real CLI 2.1.328, spike: `Edit(./<glob>)` allow rules scope the Tester, the Reviewer gets no shell, both return structured results (`docs/RESEARCH.md` section 12, recordings `tester-scope` and `reviewer-readonly`).
- A **real end-to-end run, all agents haiku**, throwaway repo (`smoke3.mjs`, in the session scratchpad): one task built, tested and reviewed, `completed`. The Builder's `git push` and outside write and the Tester's write to `src/` were all blocked and logged. Two commits on `relay/integration`, `main` and another branch unchanged, working tree clean, `run.json` equal to a rebuild, Gate 2 summary with diff stat, merge command and the Tester's quoted test output, 7 target tests passing, estimated cost $0.0157.
- Real local Git (`test/git/full-run.test.ts`): a two-task full run with real commits, refs outside `relay/*` unchanged (AC-26), no remote.

## Not verified
- **The budget prompt with real calls.** The haiku run stayed under the tiny cap I set, so no call ever hit it. It is tested with the FakeRunner, recorded cap results and the CLI prompts, not with a real over-cap call.
- The owner's real run with the default models (Opus Planner, Sonnet Builder and Reviewer, haiku Tester), and the interactive prompts in a real terminal.
- `relay resume` as a command with real agents after a Phase 3 pause, a real usage limit, and a check that an interrupted call leaves no child process.
- CI for Phase 3 (needs a push). Nothing was run on Node 20 or Ubuntu.
- Test order: the real-Git tests for `diffFor` and the full run were written after the code. Removing `--no-ext-diff --no-textconv` made the external-diff test fail, as it should. The guard, runner, pipeline, budget, CLI and report tests were written first and seen failing. The Gate 2 tests in `real-pipeline.test.ts` were written first but not run before the code.
- A Tester that writes weak tests passes. Relay only checks that the tests ran and passed.

## Known limits
- **The guard is not a sandbox.** The Tester and Builder run `npm test`, which runs whatever tests exist. Use a throwaway target.
- Cost is under-counted for a call Relay stops (interrupt or usage limit), because no result arrives.
- A raised call cap applies to every later call of the run, for all roles.
- One task at a time, because there are no worktrees yet. A failed round leaves its earlier commits in history.
- The Builder can't install packages. The target's tests must run without an install.
- A very large diff is cut for the Reviewer, who is told to read the files.

## Next steps
1. The owner does a real run and reviews. Commit, push and open a pull request when asked.
2. Plan the next phase in plan mode. The `AgentSdkRunner` has its own phase (D52), and Phase 4 is worktrees, parallel tasks, the Integrator and resume.

## For later phases
- Phase 4: the guard root becomes the task's worktree, so re-check AC-5, and the Integrator role needs guard rules and a result schema in `runners/claude/args.ts` and `parse.ts`. The `integrate: 'skip'` handling in `events/reducer.ts` goes away.
- The SDK phase must share `guard/check.ts` and add the SDK half of AC-33.
- CI showed one warning per run in Phase 1 that nobody has read.
- `gh` is installed at `C:\Program Files\GitHub CLI\`.
