// The static replay site: the run's files sit next to the page, and there is no server (AC-8).
import './zodSetup.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Replay } from './Replay.js';
import './styles.css';

// Relative, because GitHub Pages serves a project's site from a subfolder.
const get = async (path: string) => {
  const response = await fetch(`./run/${path}`);
  return response.ok ? response.text() : null;
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Replay load={() => get('events.jsonl')} fetchDiff={(name) => get(`diffs/${encodeURIComponent(name)}`)} />
  </StrictMode>,
);
