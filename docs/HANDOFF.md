# Handoff: status as of 2026-12-01

This note lets a new session continue from where the last one stopped.

## Where things are
- Phase 1 is merged into `main` (pull request #1, `de57288`), and CI passed there.
- Phase 2 is merged into `main` (pull request #2, `e1d4f37`), and CI passed on the pull request.
- Phase 3 is planned and approved (full real run with Tester and Reviewer, Gate 2, budget prompt). Work is on the `phase-3` branch.
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D32-D49 agreed), spec revision 3 (Q11-Q16). These Phase 2 records were first lost, and rebuilt on 2026-12-01 from the plan and the owner's answers.

## What Phase 2 added
- `ClaudeCodeRunner` (headless `claude -p`) for the Analyst, Planner and Builder.
- The guard hook (`packages/core/src/guard/`), which fails closed.
- Pause on any failed call, and `relay resume`.
- Local Git handling: dirty-repo refusal, `relay/integration`, engine commits.
- `relay run --spec`, which stops after one task. A warning for an unreloaded plan edit.
- A second test group, `test/git/`, that may run local Git only.

## Verified
- Windows (Node 24.5): `npm test` (505 tests), lint, build and `relay run --demo`.
- Real CLI 2.1.328, T0 spike: see `docs/RESEARCH.md` section 12. Cleaned recordings are in `fixtures/recorded/`.
- Real end-to-end run of the engine, **all agents on haiku**, scripted answers, throwaway repo: blocked `git push` and an outside write, interrupted during the Builder, resumed, one commit, `main` unchanged, 3 target tests passing.
- The `relay run` command passes its real preflight and refuses a non-repo and a dirty repo without changing them.

## Not verified
- The owner's real run with the default models (Opus Planner, Sonnet Builder).
- Prompts and Ctrl+C in a real terminal. The interruption was tested through the engine's abort signal.
- `relay resume` as a command with the real CLI (the engine's resume was run for real).
- That an interrupted call leaves no child process behind.
- A real usage limit. Its test data is built from documented fields.
- CI for Phase 2 (needs a push). Nothing was run locally on Node 20 or Ubuntu.
- The T5, T6 and T7 tests were written before the code but not run before it. Afterwards, breaking the commit step, the plan warning and the dirty check each made tests fail. The T5 runner tests had no such check.

## Known limits
- **The guard is not a sandbox.** Code the Builder writes and runs through `npm test` is not checked. Use a throwaway target.
- **Cost is under-counted** for a call that Relay stops (interrupt or usage limit), because no result arrives. The run cap uses the same total.
- A run paused at the run cap stays paused until Phase 3. A run paused at a per-call cap may hit it again, because resume keeps the run's settings.
- The Builder can't install packages. The target's tests must run without an install.

## Next steps
1. The owner does a real run and reviews.
2. Build Phase 3 from the approved plan.

## For later phases
- Phase 3 must add Tester and Reviewer rules to the guard (today only the Builder may write or run), their tool lists and result schemas in `runners/claude/args.ts`, and `parse.ts`.
- Phase 4: the guard root becomes the task's worktree, so re-check AC-5.
- CI showed one warning per run in Phase 1 that nobody has read.
- `gh` is installed at `C:\Program Files\GitHub CLI\`.
