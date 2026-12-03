// AC-40: play, pause, speed, scrub, and another log from the viewer's own computer (D77).
import { SPEEDS } from '../model/playback.js';

interface Props {
  position: number;
  total: number;
  playing: boolean;
  speed: number;
  onToggle: () => void;
  onSpeed: (speed: number) => void;
  onSeek: (position: number) => void;
  onFile: (file: File) => void;
}

export function Controls({ position, total, playing, speed, onToggle, onSpeed, onSeek, onFile }: Props) {
  return (
    <section aria-label="Replay controls" className="controls">
      {total > 0 && (
        <>
          <button type="button" onClick={onToggle}>
            <span aria-hidden="true">{playing ? '⏸ ' : '▶ '}</span>
            {playing ? 'Pause' : 'Play'}
          </button>
          <label>
            Speed{' '}
            <select value={speed} onChange={(e) => onSpeed(Number(e.target.value))}>
              {SPEEDS.map((value) => <option key={value} value={value}>{value}×</option>)}
            </select>
          </label>
          <input
            type="range" className="scrub" aria-label="Position in the run" min={1} max={total} value={position}
            onChange={(e) => onSeek(Number(e.target.value))}
          />
          <span className="muted small">Event {position} of {total}</span>
        </>
      )}
      <label className="small">
        Open a log (events.jsonl){' '}
        <input
          type="file" accept=".jsonl"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onFile(file);
            // So that the same file can be chosen again.
            e.target.value = '';
          }}
        />
      </label>
    </section>
  );
}
