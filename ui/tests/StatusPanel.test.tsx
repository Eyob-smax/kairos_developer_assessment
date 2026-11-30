import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../src/types.js';
import sampleSnapshot from './fixtures/snapshot.sample.json';
import { App } from '../src/App.js';
import { StatusPanel } from '../src/StatusPanel.js';
import { parseSnapshot } from '../src/snapshot.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function loadSample(): Snapshot {
  const parsed = parseSnapshot(sampleSnapshot);
  if (!parsed.ok) {
    throw new Error(`Sample fixture invalid: ${parsed.error}`);
  }
  return parsed.snapshot;
}

describe('StatusPanel (SPEC §11, R-MODE-1, R-LED-1, R-LED-3, R-ENTRY-1, R-ENTRY-3, R-EXIT-2, R-LOSS-1)', () => {
  it('renders simulation banner, mode, flags, cash, 6 / 100 quota, positions, stop reference, exit state, and entry-block reasons (R-MODE-1, R-LED-1, R-LED-3, R-ENTRY-1, R-ENTRY-3, R-EXIT-2)', () => {
    const snapshot = loadSample();
    render(<StatusPanel snapshot={snapshot} />);

    expect(screen.getByText('SIMULATION — no real trading')).toBeTruthy();

    const summary = within(screen.getByRole('region', { name: 'Engine summary' }));
    expect(summary.getByText('LIVE')).toBeTruthy();
    expect(summary.getByText('RISK_HALTED: CLEAR')).toBeTruthy();
    expect(summary.getByText('Recovery hold: CLEAR')).toBeTruthy();
    expect(summary.getByText('$491.94')).toBeTruthy();
    expect(summary.getByText('$4.86')).toBeTruthy();
    expect(summary.getByText('$487.08')).toBeTruthy();
    expect(summary.getByText('6 / 100')).toBeTruthy();
    expect(summary.getByText('$12.92 / $100.00')).toBeTruthy();
    expect(summary.getByText('$1.20')).toBeTruthy();
    expect(summary.getByText('$25.00')).toBeTruthy();

    // Positions: ticker, game, held quantity, stop reference B_entry (per-contract & total), exit state, latched yes/no
    const positions = within(screen.getByRole('region', { name: /Positions/ }));
    expect(positions.getByText('KXNBA-LAL-YES')).toBeTruthy();
    expect(positions.getByText('GAME-LAL-BOS')).toBeTruthy();
    expect(positions.getByText('6')).toBeTruthy();
    expect(positions.getByText('$0.78')).toBeTruthy();
    expect(positions.getByText('$4.68')).toBeTruthy();
    expect(positions.getByText('NONE')).toBeTruthy();
    expect(positions.getByText('no')).toBeTruthy();

    expect(positions.getByText('KXNBA-MIA-YES')).toBeTruthy();
    expect(positions.getByText('GAME-MIA-NYK')).toBeTruthy();
    expect(positions.getByText('4')).toBeTruthy();
    expect(positions.getByText('$0.77')).toBeTruthy();
    expect(positions.getByText('$3.08')).toBeTruthy();
    expect(positions.getByText('BLOCKED_NO_BIDS')).toBeTruthy();
    expect(positions.getByText('yes')).toBeTruthy();

    // Open orders
    const orders = within(screen.getByRole('region', { name: /Open Orders/ }));
    expect(orders.getByText('KXNBA-DEN-YES-B-1')).toBeTruthy();
    expect(orders.getByText('PENDING')).toBeTruthy();
    expect(orders.getByText('$4.86')).toBeTruthy();

    // Entry-block reasons + detail + ISO UTC timestamp
    const blocks = within(screen.getByRole('region', { name: /Entry-Block Reasons/ }));
    expect(blocks.getByText('KXNBA-GSW-YES')).toBeTruthy();
    expect(blocks.getByText('ASK_ABOVE_CAP')).toBeTruthy();
    expect(blocks.getByText('best YES ask 84c exceeds cap 80c')).toBeTruthy();
    expect(blocks.getByText('2026-11-30T09:50:40.000Z')).toBeTruthy();
    expect(blocks.getByText('EXIT_BLOCKED_NO_BIDS')).toBeTruthy();
    expect(blocks.getByText('latched exit has no YES bids')).toBeTruthy();
  });

  it('renders "not evaluated" when dailyLoss.lossCents is null and shows active halt/hold flags (R-LOSS-1, R-LOSS-2, R-PERS-2)', () => {
    const base = loadSample();
    const snapshot: Snapshot = {
      ...base,
      mode: 'EXIT_ONLY',
      riskHalted: true,
      recoveryHold: true,
      dailyLoss: { lossCents: null, haltAtCents: 2500 },
    };

    render(<StatusPanel snapshot={snapshot} />);

    expect(screen.getByText('EXIT_ONLY')).toBeTruthy();
    expect(screen.getByText('RISK_HALTED: ACTIVE')).toBeTruthy();
    expect(screen.getByText('Recovery hold: ACTIVE')).toBeTruthy();
    expect(screen.getByText('not evaluated')).toBeTruthy();
    expect(screen.getByText('$25.00')).toBeTruthy();
  });

  it('shows at most the last 20 recentAudit entries (SPEC §11)', () => {
    const base = loadSample();
    const manyAudit = Array.from({ length: 25 }, (_, i) => ({
      seq: i + 1,
      atMs: 1796032200000 + i * 1000,
      kind: 'ARMED' as const,
      target: 'PRODUCTION' as const,
      ticker: `TICKER-${i + 1}`,
    }));
    const snapshot: Snapshot = { ...base, recentAudit: manyAudit };

    render(<StatusPanel snapshot={snapshot} />);

    const audit = within(screen.getByRole('region', { name: 'Recent Audit (20)' }));
    expect(audit.queryByText('TICKER-5')).toBeNull();
    expect(audit.getByText('TICKER-6')).toBeTruthy();
    expect(audit.getByText('TICKER-25')).toBeTruthy();
  });
});

describe('App snapshot loading and error handling (SPEC §11, R-PERS-1)', () => {
  it('renders clear error message when initial snapshot fetch has invalid schema (SPEC §11, R-PERS-1)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        text: async () => JSON.stringify({ schemaVersion: 99 }),
      }),
    );

    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Unsupported schemaVersion');
    expect(screen.getByText('SIMULATION — no real trading')).toBeTruthy();
  });

  it('loads a valid snapshot via file input without control buttons (SPEC §11)', async () => {
    const sample = loadSample();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: async () => '',
      }),
    );

    const { container } = render(<App />);
    await screen.findByRole('alert');

    // Verify no trading/control buttons exist
    expect(container.querySelectorAll('button')).toHaveLength(0);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    const updated = { ...sample, mode: 'DEMO' as const };
    const file = new File([JSON.stringify(updated)], 'custom.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', {
      value: async () => JSON.stringify(updated),
    });

    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText('DEMO')).toBeTruthy();
    });
  });
});
