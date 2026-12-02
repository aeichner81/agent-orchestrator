# Handoff: status as of 2026-12-02

This note lets a new session, or a colleague, continue from where the last one stopped.

## Where things are
- Phases 1 to 5 are merged into `main` (pull requests #1 to #5). CI passed on each.
- Plan and decisions: `docs/PLAN.md`, `docs/DECISIONS.md` (D1-D73 agreed), spec revision 6 (Q1-Q27).
- Project rules are in `CLAUDE.md`. Notably: ask before changing behaviour that the spec or a decision sets.
- **Open issue to pick up first:** the stalled rework round, below.

## Open issue: a rework round can stall the run
Found on 2026-12-02 in a real run with every agent on haiku, two parallel tasks. **Not fixed. It needs the owner's decision, because it changes D39.**

### What happened
The target's `package.json` had `"type": "module"`. Its `CLAUDE.md` said plain Node, with tests using `node:test`.

1. The **first Builder** of task T2 wrote `src/tip.js` and `test/split.test.js` in CommonJS (`require`, `module.exports`), and its commit was accepted.
2. The Tester added a test in the same style, ran `npm test` and correctly reported a failure: `ReferenceError: require is not defined in ES module scope`.
3. The task went back to the Builder with that report (round 2).
4. The second Builder changed no files. Relay raised `The Builder changed nothing, so there is nothing to commit` and paused the run (`agent_failed`). The other task was stopped too, part way through its review.

### Why the second Builder changed nothing (from its transcript)
- It identified the cause correctly: CommonJS code in an ES module package.
- It believed the fix needed `package.json` or a rename to `.cjs`, and that this was outside the task's files. The task listed "Likely files: src/tip.js" and said "Add nothing else". In fact it could have rewritten both of its files with `import` and `export`.
- Its shell command was denied (not a configured command), and one read was denied because it used the wrong path for the spec copy, leaving out `worktrees/T2`. Both denials were correct.
- It returned a normal result whose summary began "Status: BLOCKED" and asked the operator for a decision.

### Why this is a problem
- `commit()` in `packages/core/src/engine/engine.ts` throws when a Builder has nothing to commit (D39). That pauses the run (D32), the same as a crash.
- The throw happens before `agent_finished`, so **the Builder's explanation never reaches `events.jsonl`, the report or the dashboard**. It is only in `.relay/runs/<id>/transcripts/builder-<task>-<attempt>.jsonl`.
- The round limit never applies, because nothing counts as a rejection. The task cannot reach Needs human, so the operator is never offered a retry with a note (D10).
- `relay resume` runs the same call again. If the Builder again changes nothing, it pauses again. This was confirmed with scripted fakes. The real run was never resumed, so what the model would do is unknown.

### Reproduce it
Save as `packages/core/test/rework-stall.test.ts` and run `npx vitest run --project unit packages/core/test/rework-stall.test.ts`. It passes today, because it asserts the current behaviour.

```ts
import { afterAll, expect, it } from 'vitest';
import { resumeRun, startRun } from '../src/index.js';
import { harness, testFails } from './support/harness.js';
import { task } from './support/graphs.js';
import { removeTempDirs } from './support/tmp.js';
import { fakeWorkspace, passingChecks } from './support/workspace.js';

afterAll(removeTempDirs);

it('stalls when a Builder sent back for rework changes nothing', async () => {
  const setup = await harness({ tasks: [task('T1')], overrides: { 'tester:T1:1': testFails('boom') } });
  setup.deps.workspace = fakeWorkspace({
    commitAll: async (_dir, _message, marker) => (marker.includes('builder:T1:2') ? null : 'abcdef1234567'),
  }).workspace;
  setup.deps.checks = passingChecks();
  const first = await startRun({ specPath: setup.specPath, targetDir: setup.targetDir }, setup.deps);
  expect(first.outcome).toBe('paused');
  expect(first.state.message).toContain('The Builder changed nothing');
  const again = await resumeRun({ targetDir: setup.targetDir, runId: first.runId }, setup.deps);
  expect(again.outcome).toBe('paused');
  expect(again.state.tasks.T1?.history).toHaveLength(1);
});
```

### Suggested fix (not agreed)
In a rework round only (the task already has a rejection), treat "changed nothing" as another rejection by the Builder instead of a failed call:

- it counts towards `maxReviewRounds` (D19), so the task ends at Needs human, where the operator can retry with a note (D10);
- the Builder's summary goes into the rejection details, so it shows in the log, report and dashboard;
- a **first** attempt that changes nothing stays a failed call, as D39 says.

Likely places: `commit()` and `consume()` in `engine/engine.ts`; `sendBack()`, `Rejection.by` and `describeRejection()` in `events/reducer.ts`; the event types if the new rejection needs a new field; the dashboard's board and arrows follow from the events. Take care with resume: a run killed just after a commit must still recognise that commit (D45).

The other option considered was letting the Tester run again without a change. It would probably repeat the same failure.

Separately worth considering: whether the Builder's instructions should say that "Likely files" is a hint and not a limit.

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
1. Decide about the stalled rework round, then fix it.
2. The owner does a real run and looks at the dashboard.
3. Plan Phase 6 (replay and static site) or the SDK runner phase (D52), in plan mode first.

## For later phases
- Phase 6: feed `buildModel` the first n events for play and scrub, and bundle `diffs/`. The static site has no server, so `fetchDiff` and the event source need file-based versions.
- The SDK phase must share `guard/check.ts`, call `AgentCall.transcript`, and add the SDK half of AC-33.
- If npm crashes resolving packages, use `npx npm@11.21.3 install` (D31).
