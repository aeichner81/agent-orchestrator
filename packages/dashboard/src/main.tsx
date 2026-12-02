import './zodSetup.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './styles.css';

const fetchDiff = async (name: string, runId: string) => {
  const response = await fetch(`/api/diff/${encodeURIComponent(name)}?run=${encodeURIComponent(runId)}`);
  return response.ok ? response.text() : null;
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App createSource={() => new EventSource('/api/events')} fetchDiff={fetchDiff} />
  </StrictMode>,
);
