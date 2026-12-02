// AC-39: cost against budget, tokens per agent, elapsed time, tasks done.
import { useEffect, useState } from 'react';
import { money, type Meters as Values } from '../model/model.js';

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/** Counts up while the run is running. */
function useElapsed(startedAt: string | null, endedAt: string | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endedAt !== null) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [endedAt]);
  if (startedAt === null) return '0s';
  return duration((endedAt === null ? now : Date.parse(endedAt)) - Date.parse(startedAt));
}

const status = (values: Values) => {
  if (values.status === 'finished') return `Finished: ${values.outcome}`;
  return values.status === 'paused' ? '⏸ Paused' : '● Running';
};

export function Meters({ meters }: { meters: Values }) {
  const elapsed = useElapsed(meters.startedAt, meters.endedAt);
  const share = meters.capUsd ? Math.min(1, meters.costUsd / meters.capUsd) : 0;
  return (
    <section aria-label="Meters" className="meters">
      <p className="status">{status(meters)}</p>
      {meters.resumeCommand && (
        <div className="notice">
          <p>{meters.message}</p>
          <code>{meters.resumeCommand}</code>
        </div>
      )}
      <div className="figures">
      <div className="tiles">
        <div className="tile">
          <span className="label">Cost so far</span>
          <span className="value">{money(meters.costUsd)}</span>
          <span className="muted">of {meters.capUsd === null ? '?' : money(meters.capUsd)}</span>
          <div className="bar" role="meter" aria-label="Budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
            <div className={share >= 0.8 ? 'fill high' : 'fill'} style={{ width: `${share * 100}%` }} />
          </div>
          <span className="muted small">Estimated equivalent API cost</span>
        </div>
        <div className="tile">
          <span className="label">Tasks done</span>
          <span className="value">{`${meters.tasksDone} / ${meters.tasksTotal}`}</span>
        </div>
        <div className="tile">
          <span className="label">Elapsed time</span>
          <span className="value">{elapsed}</span>
        </div>
      </div>
      {meters.tokens.length > 0 && (
        <details open>
          <summary>Tokens per agent</summary>
          <table>
            <thead>
              <tr><th>Agent</th><th>Input</th><th>Output</th><th>Est. cost</th></tr>
            </thead>
            <tbody>
              {meters.tokens.map((t) => (
                <tr key={t.agent}>
                  <td>{t.agent}</td><td>{t.input}</td><td>{t.output}</td><td>{money(t.usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      </div>
    </section>
  );
}
