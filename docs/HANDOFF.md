# Handoff: status as of 2026-11-29

This note lets a new session continue from where the last one stopped.

## Done
- Planning: `specs/001-agent-relay.md` (approved, revision 2 adds Q7-Q10), `docs/PLAN.md`, `docs/RESEARCH.md` and `docs/DECISIONS.md` (D1-D31). D28-D31 were accepted on 2026-11-28.
- **Phase 1 is built**: npm workspaces (`packages/core`, `packages/cli`), task-graph validation, config and agent loading, event log and reducer, FakeRunner, engine (gates, scheduler, task loop, budget pause, resume), `REPORT.md`, and `relay run --demo`.
- It is on the `phase-1` branch, in pull request #1 into `main`: https://github.com/aeichner81/agent-orchestrator/pull/1
- Verified on Windows (Node 24.5, npm 11.5.1): 202 tests pass, and lint and build pass (last run after the timeout fix). `npx relay run --demo` completed before the Phase 1 commit.
- CI (Ubuntu, Node 20): on the first commit, the push run passed. The pull request run failed because one resume test took 5,024 ms against Vitest's 5,000 ms default. Commit `07033f2` gives the two resume-after-every-event tests 30 s, and the checks then passed.

## Not verified
- CI showed one warning per run on the runs that were looked at. Nobody has read it.
- Nothing was tested on Node 20 locally.
- The interactive prompts are tested in-process only. No CLI command reaches them until real runs arrive in Phase 2.

## Waiting on the owner
- Review and merge pull request #1.

## Tooling notes
- The GitHub CLI (`gh`) wasn't found on the owner's machine, so the pull request was created in the browser. The desktop app couldn't link it, so it isn't tracking CI.
- npm 11.5.1 crashed resolving dependencies without a lockfile (D31). Adding packages might trigger it again. `npx npm@11.21.3 install` created the lockfile.

## Open points for Phase 2 planning
- D28 is agreed for Phase 1, with a revisit before Phase 2: should a real agent call that fails for a temporary reason still end the run for good?
- An agent file has `maxBudgetUsd` and `maxTurns`, and the config has `maxUsdPerCall` and `maxTurnsPerCall`. The spec doesn't say which wins. Phase 1 passes both to the runner.
- If the run ends while an operator prompt is waiting (an agent fails, for example), the prompt isn't cancelled. The real CLI needs to cancel it.
- At Gate 1, choosing approve after editing `tasks.json` without reload uses the last valid plan and ignores the edit. A warning would help (a suggestion, not in the spec).
- Re-check `docs/RESEARCH.md` against the live docs.

## For later phases
- The AC-9 test trap blocks all child processes. Phase 4's tests on a temporary git repo (and possibly AC-25 and AC-26 earlier) need a decision, for example a separate test project that allows only local `git`.
- `relay resume` has no CLI command yet. `resumeRun` exists in core (Phase 4).

## Next steps
1. The owner reviews, tests and merges pull request #1.
2. Plan Phase 2 in plan mode.
