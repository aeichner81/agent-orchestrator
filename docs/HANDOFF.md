# Handoff: status as of 2026-12-02

This note lets a new session continue from where the last one stopped.

## Where things are
- Phases 1 to 4 are merged into `main` (pull requests #1 to #4). CI passed on all four.
- **Phase 5 (live dashboard) is built** on the local `phase-5` branch. **Nothing is committed or pushed.**
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D1-D73 agreed), spec revision 6 (Q1-Q27).

## What Phase 5 added
- `relay ui [run-id] [--repo <folder>] [--port <n>] [--no-open]` (D70): a read-only server on 127.0.0.1 (`packages/cli/src/ui/`) that serves the page, a server-sent event stream and the diff files only (D71).
- `packages/dashboard` (Vite, React, plain CSS): meters, task board, swimlanes and a detail pane. `src/model/model.ts` works everything out from the events, so replay can reuse it.
- `@agent-relay/core/browser`: the event schema, reducer and log parser without Node imports.
- Diff patches in `.relay/runs/<id>/diffs/` (D68).
- `npm run build` now also type-checks and builds the dashboard.

## AC to tests
| AC | Tests |
|---|---|
| AC-35 live updates | `cli/test/ui.test.ts`, `dashboard/test/app.test.tsx` |
| AC-36 swimlanes | `dashboard/test/model.test.ts`, `app.test.tsx` |
| AC-37 task board | `model.test.ts`, `app.test.tsx` |
| AC-38 detail pane | `model.test.ts`, `app.test.tsx`, `core/test/diff-files.test.ts`, `test/git/worktrees.test.ts` |
| AC-39 meters | `model.test.ts`, `app.test.tsx` |

## Verified
- Windows (Node 24.5): `npm test` (818 tests), lint, build, `relay run --demo`.
- In the built-in browser: a recorded run appended live, switching to a newer run, a rejection arrow, light, dark and a 375px width.
- A real haiku run watched live: "waiting" before the run, two Builders at once, the pause with its resume command, and real diffs in the detail pane.

## Not verified
- CI for Phase 5, including `npm ci` and the dashboard build on Ubuntu. Node 20 was not run locally.
- `relay ui` opening the default browser (I always used `--no-open`), and Ctrl+C stopping it in a real terminal.
- A very large run: width and speed. The model is rebuilt from all events on every new one.
- Test order: the diff-file, model, readable-text and browser-entry tests were seen failing or written before their module existed, except `model.test.ts`'s first 16, which were not run before the code. `ui.test.ts` and `app.test.tsx` were written first but not run before the code. The auto-scroll has no test.

## Found in the Phase 5 real run (needs the owner's decision)
- **A rework round can stall.** The haiku Tester wrote a CommonJS test in an ES module project, so it failed. The Builder it was sent back to changed nothing, which pauses the run (D39). Resuming would likely repeat it. Options include treating "changed nothing" in a rework round as a rejection that counts as a round, or letting the next stage run again.
- The haiku Reviewer tried a Bash call and a read outside its worktree. Both were blocked and logged.

## Known limits
- Diffs and tool summaries in the run folder contain your source and paths. The server has no password: any program on your machine can read what it serves while it runs.
- Demo runs have no diffs.
- `npm audit` reports a critical advisory in `cross-spawn` 7.0.6, a dependency of `eslint` (development only). Not changed.
- The earlier limits still apply: the guard is not a sandbox, Relay runs build and test on each merge, and only `node --test` was checked with worktrees.

## Still open from earlier
- The owner's real run with the default models.
- A hard kill during a parallel run, a real usage limit, a real over-cap call.

## Next steps
1. The owner looks at the dashboard and reviews. Commit, push and open a pull request when asked.
2. Decide about the stalled rework round.
3. Plan Phase 6 (replay and static site) or the SDK runner phase (D52).

## For later phases
- Phase 6: feed `buildModel` the first n events for play and scrub, and bundle `diffs/`. The static site has no server, so `fetchDiff` and the event source need file-based versions.
- The SDK phase must share `guard/check.ts`, call `AgentCall.transcript`, and add the SDK half of AC-33.
- `gh` is installed at `C:\Program Files\GitHub CLI\`.
