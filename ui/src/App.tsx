// Read-only React shell: fetches ./snapshot.json and confirms file-picker uploads via SweetAlert2.
import { useEffect, useState, type ChangeEvent } from 'react';
import Swal from 'sweetalert2';
import type { Snapshot } from '../../src/types.js';
import { StatusPanel } from './StatusPanel.js';
import { parseSnapshot } from './snapshot.js';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string; source: string }
  | { kind: 'ready'; snapshot: Snapshot; source: string };

function parseJsonAndValidate(rawText: string, source: string): LoadState {
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid JSON';
    return { kind: 'error', source, message: `Failed to parse ${source}: ${msg}` };
  }
  const parsed = parseSnapshot(json);
  if (!parsed.ok) {
    return { kind: 'error', source, message: `Invalid snapshot in ${source}: ${parsed.error}` };
  }
  return { kind: 'ready', snapshot: parsed.snapshot, source };
}

export function App() {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    let active = true;
    fetch('./snapshot.json')
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        return res.text();
      })
      .then((text) => {
        if (active) {
          setState(parseJsonAndValidate(text, './snapshot.json'));
        }
      })
      .catch((err) => {
        if (active) {
          const msg = err instanceof Error ? err.message : String(err);
          setState({
            kind: 'error',
            source: './snapshot.json',
            message: `Could not load ./snapshot.json: ${msg}`,
          });
        }
      });

    return () => {
      active = false;
    };
  }, []);

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    const confirmation = await Swal.fire({
      title: 'Load snapshot JSON?',
      text: `Replace the current read-only view with "${file.name}"?`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: 'Load snapshot',
      cancelButtonText: 'Cancel',
    });
    if (!confirmation.isConfirmed) {
      return;
    }

    try {
      const text = await file.text();
      setState(parseJsonAndValidate(text, file.name));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setState({
        kind: 'error',
        source: file.name,
        message: `Could not read ${file.name}: ${msg}`,
      });
    }
  }

  return (
    <main className="app-shell">
      <header className="top-bar">
        <div>
          <h1>Kairos Safe Trading Simulation</h1>
          <p className="subtitle">
            Read-only status panel
            {state.kind !== 'loading' ? ` (source: ${state.source})` : ''}
          </p>
        </div>
        <label className="file-picker">
          <span>Load snapshot JSON</span>
          <input type="file" accept=".json" onChange={handleFileChange} />
        </label>
      </header>

      {state.kind === 'loading' && (
        <div className="panel">
          <div className="sim-banner" role="note">
            Simulation only. No real trading.
          </div>
          <p className="status-box">Loading snapshot.json...</p>
        </div>
      )}

      {state.kind === 'error' && (
        <div className="panel">
          <div className="sim-banner" role="note">
            Simulation only. No real trading.
          </div>
          <div className="error-box" role="alert">
            <strong>Snapshot load error:</strong> {state.message}
          </div>
        </div>
      )}

      {state.kind === 'ready' && <StatusPanel snapshot={state.snapshot} />}
    </main>
  );
}
