# Handoff: status as of 2026-12-03

This note lets a new session, or a colleague, continue from where the last one stopped.

## Where things are
- Phases 1 to 6 are merged into `main`. The replay is live at https://makers-guild.github.io/agent-orchestrator/ (AC-8).
- The repo is `makers-guild/agent-orchestrator` and is public.
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D1-D81), spec revision 9 (Q1-Q32).
- Project rules are in `CLAUDE.md`. Notably: ask before changing behaviour that the spec or a decision sets.
- Phase 7 has started. D81 (re-test once) is covered by `core/test/rework-stall.test.ts` only, not by a real run.

## Phase 6
- `npm run build:replay` (D78), the replay page (`dashboard/src/Replay.tsx`), `cli/src/replay/export.ts`, `.github/workflows/pages.yml`.
- AC-40: `dashboard/test/replay.test.tsx`. AC-41: `cli/test/replay-export.test.ts`.
- `fixtures/replay/` is a real haiku run: 6 tasks, one needing a human, then a retry.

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
1. Phase 7, in the order in `docs/PLAN.md`. Next: the forecaster brief and `docs/METHOD.md`.
2. The SDK runner (D52), when the owner wants it.

## For later phases
- Phase 6: feed `buildModel` the first n events for play and scrub, and bundle `diffs/`. The static site has no server, so `fetchDiff` and the event source need file-based versions.
- The SDK phase must share `guard/check.ts`, call `AgentCall.transcript`, and add the SDK half of AC-33.
- If npm crashes resolving packages, use `npx npm@11.21.3 install` (D31).
