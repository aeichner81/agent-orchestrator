# Handoff: status as of 2026-12-02

This note lets a new session continue from where the last one stopped.

## Where things are
- Phases 1, 2 and 3 are merged into `main` (pull requests #1 to #3). CI passed on all three.
- **Phase 4 is built** on the local `phase-4` branch. **Nothing is committed or pushed.**
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D1-D67 agreed), spec revision 5 (Q1-Q24).

## What Phase 4 added
- **A worktree per task** (AC-16, D59, D62): `<target>/.relay/worktrees/<id>` on `relay/task-<id>`, taken from `relay/integration`. Removed after merging, kept for a Needs-human task. Each gets its own copy of the spec.
- **Parallel tasks** (D60): real runs follow `maxParallel` (default 2). `--first-task` stays at one.
- **Integration by Relay** (AC-19, D63): `merge --no-ff --no-commit`, then build and test, then commit or abort. A failure goes back to the Builder and counts as a round, after `relay/integration` is merged into the task branch (D64).
- **Integrator agent** (D65): only for conflicts. Read, Grep, Glob, and Edit on the conflicted files only.
- **Resume** (AC-6, D67): reuses worktrees, redoes a half-done merge, recognises a committed one.
- **Transcripts** (AC-29): `.relay/runs/<id>/transcripts/<role>-<task>-<attempt>.jsonl`. The first line of each call holds its prompt.

## Verified
- Windows (Node 24.5): `npm test` (742 tests, both groups), lint, build, `relay run --demo`.
- Spike on real CLI 2.1.328: `docs/RESEARCH.md` section 12, "Worktrees".
- **Real run, all agents haiku** (`smoke4.mjs`, session scratchpad): two parallel tasks touching one file, run stopped through the engine's abort signal during a Tester, finished with the real `relay resume` command. Relay merged T1, the Integrator resolved the conflict in T2, both merged, `main` unchanged, target clean, no worktrees left, 2 target tests passing, estimated cost $0.0189. Gate 2 was answered through piped input.
- Real local Git (`test/git/`): worktrees, merging, a real conflict, a failed check, kill and resume during a Builder and during a merge.

## Not verified
- **The owner's real run with the default models.**
- A hard kill of the process (closing the terminal) or Ctrl+C in a real terminal during a parallel run, and that no child processes are left behind.
- A real usage limit, and **the budget prompt with a real over-cap call**.
- `NodeProjectChecks` timeout and kill on a real process tree (its tests fake the process).
- Targets whose test runner is not `node --test`. Others may pick up tests inside `.relay/worktrees`.
- CI for Phase 4 (needs a push). Nothing was run on Node 20 or Ubuntu.
- Test order: `integration.test.ts` and the Phase 4 real-Git full-run and resume tests were written but not seen failing before the code. Afterwards, breaking merge turn-taking, the failed-check path, the abort on error and the marker check each made tests fail. The worktree, integrator, transcript and CLI tests were seen failing first; `commands.test.ts` was written first but not run before the code.

## Known limits
- **The guard is not a sandbox, and Relay itself runs the build and test commands on each merge**, so agent-written code runs outside the guard. Use a throwaway target.
- The Integrator is held to the conflicted files, not to the conflicting sections within them.
- A conflicted file name containing glob characters may not match its allow rule.
- Worktrees have no `node_modules` of their own. They resolve the target's. Other ecosystems may not work, and the Builder can't install packages.
- Files that the checks change in the target stay there, and could block a later merge, which pauses the run.
- A later run refuses a `relay/task-<id>` branch that holds unmerged work. Merge or delete it first. Task branches are never deleted by Relay.
- Parallel runs use the Pro limit about twice as fast.
- Cost is under-counted for a call Relay stops.
- Transcripts contain file contents the agents read.

## Next steps
1. The owner does a real run and reviews. Commit, push and open a pull request when asked.
2. Plan the next phase in plan mode: Phase 5 (live dashboard), or the SDK runner phase (D52).

## For later phases
- The SDK phase must share `guard/check.ts`, call `AgentCall.transcript`, and add the SDK half of AC-33.
- Phase 5 reads `events.jsonl`. The model of a merge that Relay did itself is `relay`.
- CI showed one warning per run in Phase 1 that nobody has read.
- `gh` is installed at `C:\Program Files\GitHub CLI\`.
