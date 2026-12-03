# Handoff: status as of 2026-12-03

This note lets a new session, or a colleague, continue from where the last one stopped.

## Where things are
- Phases 1 to 5 are merged into `main` (pull requests #1 to #5). CI passed on each.
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D1-D80 agreed), spec revision 8 (Q1-Q31).
- Project rules are in `CLAUDE.md`. Notably: ask before changing behaviour that the spec or a decision sets.
- The stalled rework round (a Builder sent back for rework changed nothing and the run paused for good) is fixed: D74, spec Q28, tests in `core/test/rework-stall.test.ts`. A real haiku run on 2026-12-03 completed with the change, but no task was sent back, so the rework path is covered by tests only.

## Phase 6 (on branch `phase-6`)
- `npm run build:replay` (D78), the replay page (`dashboard/src/Replay.tsx`), `cli/src/replay/export.ts`, `.github/workflows/pages.yml`.
- AC-40: `dashboard/test/replay.test.tsx`. AC-41: `cli/test/replay-export.test.ts`.
- `fixtures/replay/` is a real haiku run: 6 tasks, one needing a human, then a retry.
- **Not verified:** AC-8. It needs a merge to `main` and Pages enabled in the repo settings (Source: GitHub Actions). The workflow has not run.

## Open issue: a wrong Tester failure can't be re-tested directly
Seen in the recorded run. The Tester reported a failure because it could not read the spec. The Builder rightly changed nothing, so under D74 the task reached Needs human without being tested again. Retrying worked only because the operator's note asked for a small change. Needs the owner's decision.

## What Phase 5 added
- `relay ui [run-id] [--repo <folder>] [--port <n>] [--no-open]` (D70): a read-only server on 127.0.0.1 (`packages/cli/src/ui/`) that serves the page, a server-sent event stream and the diff files only (D71).
- `packages/dashboard` (Vite, React, plain CSS): meters, task board, swimlanes and a detail pane. `src/model/model.ts` works everything out from the events, so replay can reuse it.
- `@agent-relay/core/browser`: the event schema, reducer and log parser without Node imports.
- Diff patches in `.relay/runs/<id>/diffs/` (D68).
- `npm run build` now also type-checks and builds the dashboard.

## AC to tests (Phase 5)
| AC | Tests |
|---|---|
| AC-35 live updates | `cli/test/ui.test.ts`, `dashboard/test/app.test.tsx` |
| AC-36 swimlanes | `dashboard/test/model.test.ts`, `app.test.tsx` |
| AC-37 task board | `model.test.ts`, `app.test.tsx` |
| AC-38 detail pane | `model.test.ts`, `app.test.tsx`, `core/test/diff-files.test.ts`, `test/git/worktrees.test.ts` |
| AC-39 meters | `model.test.ts`, `app.test.tsx` |

## Verified
- Windows (Node 24.5): `npm test` (818 tests), lint, build, `relay run --demo`. CI on Ubuntu passed for pull request #5.
- In the built-in browser: a recorded run appended live, switching to a newer run, a rejection arrow, light, dark and a 375px width.
- A real haiku run watched live: "waiting" before the run, two Builders at once, the pause with its resume command, and real diffs in the detail pane.

## Not verified
- Node 20 was not run locally.
- `relay ui` opening the default browser (always run with `--no-open`), and Ctrl+C stopping it in a real terminal.
- A very large run: width and speed. The model is rebuilt from all events on every new one.
- Test order: `ui.test.ts`, `app.test.tsx` and the first 16 tests of `model.test.ts` were not run before their code. The auto-scroll has no test.

## Known limits
- **The guard is not a sandbox, and Relay runs the build and test commands on each merge**, so agent-written code runs outside the guard. Use a throwaway target.
- Diffs, transcripts and tool summaries in the run folder contain source and local paths. The dashboard server has no password: any program on the machine can read what it serves while it runs.
- Demo runs have no diffs.
- Only `node --test` was checked with worktrees. Other test runners may pick up tests inside `.relay/worktrees`.
- Worktrees resolve the target's `node_modules`. The Builder can't install packages.
- The Integrator is held to the conflicted files, not to the conflicting sections.
- Cost is under-counted for a call Relay stops.
- `npm audit` reports a critical advisory in `cross-spawn` 7.0.6, a dependency of `eslint` (development only). Not changed.

## Still open from earlier
- The owner's real run with the default models. Every real run so far used haiku for all agents.
- A hard kill during a parallel run, a real usage limit, a real over-cap call.

## Next steps
1. The owner does a real run and looks at the dashboard.
2. Plan Phase 6 (replay and static site) or the SDK runner phase (D52), in plan mode first.

## For later phases
- Phase 6: feed `buildModel` the first n events for play and scrub, and bundle `diffs/`. The static site has no server, so `fetchDiff` and the event source need file-based versions.
- The SDK phase must share `guard/check.ts`, call `AgentCall.transcript`, and add the SDK half of AC-33.
- If npm crashes resolving packages, use `npx npm@11.21.3 install` (D31).
