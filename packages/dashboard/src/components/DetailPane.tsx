// AC-38: the prompt summary, tool calls, diff and verdict of the clicked block.
import { useEffect, useState } from 'react';
import { money, shortPaths, type Block } from '../model/model.js';
import { duration } from './Meters.js';

/** Null if there is no such patch. */
export type FetchDiff = (name: string, runId: string) => Promise<string | null>;

function useDiff(block: Block | null, runId: string, fetchDiff: FetchDiff) {
  const name = block?.diffName ?? null;
  // A running block gets its patch when it finishes, so it is asked for again then.
  const status = block?.status;
  const [diff, setDiff] = useState<{ name: string; text: string | null } | null>(null);
  useEffect(() => {
    let wanted = true;
    setDiff(null);
    if (name === null) return undefined;
    fetchDiff(name, runId)
      .catch(() => null)
      .then((text) => {
        if (wanted) setDiff({ name, text });
      });
    return () => {
      wanted = false;
    };
  }, [name, runId, status]);
  return name === null ? { loading: false, text: null } : { loading: diff?.name !== name, text: diff?.text ?? null };
}

interface Props {
  block: Block | null;
  runId: string;
  targetDir: string;
  demo: boolean;
  fetchDiff: FetchDiff;
}

export function DetailPane({ block, runId, targetDir, demo, fetchDiff }: Props) {
  const diff = useDiff(block, runId, fetchDiff);
  return (
    <section aria-label="Details" className="details">
      {!block ? (
        <p className="muted">Click a block to see what that agent did.</p>
      ) : (
        <>
          <h2>{block.promptSummary}</h2>
          <p className="muted small">
            {[block.model, block.status, block.durationMs === null ? null : duration(block.durationMs), `${money(block.costUsd)} estimated`]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {block.verdict && (
            <>
              <h3>Verdict: {block.verdict.verdict.replace('_', ' ')} (round {block.verdict.round})</h3>
              {block.verdict.details.length > 0 && (
                <ol>{block.verdict.details.map((point, i) => <li key={i}>{point}</li>)}</ol>
              )}
            </>
          )}
          {block.problems.length > 0 && (
            <>
              <h3>⚠ Blocked or failed</h3>
              <ul>{block.problems.map((problem, i) => <li key={i}>{shortPaths(problem, targetDir)}</li>)}</ul>
            </>
          )}
          <h3>Tool calls ({block.tools.length})</h3>
          {block.tools.length === 0 ? (
            <p className="muted">None recorded.</p>
          ) : (
            <ul className="tools">
              {block.tools.map((call, i) => <li key={i}><strong>{call.tool}</strong> {shortPaths(call.summary, targetDir)}</li>)}
            </ul>
          )}
          {block.messages.length > 0 && (
            <>
              <h3>Messages</h3>
              {block.messages.map((message, i) => <p key={i}>{message}</p>)}
            </>
          )}
          <h3>Diff</h3>
          {diff.loading ? (
            <p className="muted">Loading…</p>
          ) : diff.text === null ? (
            <p className="muted">No diff for this block.{demo ? ' Demo runs have none.' : ''}</p>
          ) : (
            <pre className="diff">
              {diff.text.split('\n').map((line, i) => (
                <span key={i} className={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined}>
                  {line}
                  {'\n'}
                </span>
              ))}
            </pre>
          )}
        </>
      )}
    </section>
  );
}
