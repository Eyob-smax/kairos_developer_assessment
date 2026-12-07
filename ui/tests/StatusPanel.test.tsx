import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Swal from 'sweetalert2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../src/types.js';
import sampleSnapshot from './fixtures/snapshot.sample.json';
import { App } from '../src/App.js';
import { StatusPanel } from '../src/StatusPanel.js';
import { parseSnapshot } from '../src/snapshot.js';

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  window.scrollTo = vi.fn();
});

afterEach(() => {
  Swal.close();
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

describe('StatusPanel', () => {
  it('shows mode, cash, quota, positions and entry blocks', () => {
    const snapshot = loadSample();
    render(<StatusPanel snapshot={snapshot} />);

    expect(screen.getByText('Simulation only. No real trading.')).toBeTruthy();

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

    const orders = within(screen.getByRole('region', { name: /Open Orders/ }));
    expect(orders.getByText('KXNBA-DEN-YES-B-1')).toBeTruthy();
    expect(orders.getByText('PENDING')).toBeTruthy();
    expect(orders.getByText('$4.86')).toBeTruthy();

    const blocks = within(screen.getByRole('region', { name: /Entry-Block Reasons/ }));
    expect(blocks.getByText('KXNBA-GSW-YES')).toBeTruthy();
    expect(blocks.getByText('ASK_ABOVE_CAP')).toBeTruthy();
    expect(blocks.getByText('best YES ask 84c exceeds cap 80c')).toBeTruthy();
    expect(blocks.getByText('2026-11-30T09:50:40.000Z')).toBeTruthy();
    expect(blocks.getByText('EXIT_BLOCKED_NO_BIDS')).toBeTruthy();
    expect(blocks.getByText('latched exit has no YES bids')).toBeTruthy();
  });

  it('shows "not evaluated" for an unknown loss and the halt flags', () => {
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
    expect(screen.getByRole('alert').textContent).toContain('Risk halt active');
    expect(screen.getByText('Recovery hold: ACTIVE')).toBeTruthy();
    expect(screen.getByText('not evaluated')).toBeTruthy();
    expect(screen.getByText('$25.00')).toBeTruthy();
  });

  it('shows expanded Scenario 1 baseline, slot, and exit metrics when present', () => {
    const base = loadSample();
    const snapshot: Snapshot = {
      ...base,
      dayUtc: '2026-11-30',
      baseline: {
        openingCashCents: 50_000,
        openingEquityCents: 50_000,
        maxBuyDebitCents: 500,
        dailyGrossBuySpendCapCents: 50_000,
        grossBuySpendTodayCents: 1_292,
        perGameExposureCapCents: 1_000,
      },
      slots: { activeContracts: 3, max: 20 },
      exits: { filledSellOrders: 2, completedRoundTrips: 1 },
    };

    render(<StatusPanel snapshot={snapshot} />);

    const summary = within(screen.getByRole('region', { name: 'Engine summary' }));
    expect(summary.getByText(/Day \(UTC\): 2026-11-30/)).toBeTruthy();
    expect(summary.getByText('3 / 20')).toBeTruthy();
    expect(summary.getByText('2 / 1')).toBeTruthy();
    expect(summary.getByText('$5.00')).toBeTruthy();
    expect(summary.getByText('$10.00')).toBeTruthy();
    expect(summary.getByText('$12.92 / $500.00')).toBeTruthy();
  });

  it('shows up to the last 50 audit entries and formats audit details cleanly', () => {
    const base = loadSample();
    const manyAudit = Array.from({ length: 55 }, (_, i) => ({
      seq: i + 1,
      atMs: 1796032200000 + i * 1000,
      kind: 'ARMED' as const,
      target: 'PRODUCTION' as const,
      ticker: `TICKER-${i + 1}`,
      ...(i === 54 ? { detail: { priceCents: 78, renewed: false } } : {}),
    }));
    const snapshot: Snapshot = { ...base, recentAudit: manyAudit };

    render(<StatusPanel snapshot={snapshot} />);

    const audit = within(screen.getByRole('region', { name: 'Recent Audit (50)' }));
    expect(audit.queryByText('TICKER-5')).toBeNull();
    expect(audit.getByText('TICKER-6')).toBeTruthy();
    expect(audit.getByText('TICKER-55')).toBeTruthy();
    expect(audit.getByText('armed @ $0.78 (<= $0.79)')).toBeTruthy();
  });

  it('shows Action column tags for BUY, STOP LOSS FIRED, SELL ATTEMPT, SELL FILLED, and CANCEL', () => {
    const base = loadSample();
    const snapshot: Snapshot = {
      ...base,
      recentAudit: [
        {
          seq: 1,
          atMs: 1796032203500,
          kind: 'COMMAND_EMITTED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: { commandId: 'cmd-1', type: 'PLACE_ORDER', orderId: 'KXNBA-LAL-YES-B-1' },
        },
        {
          seq: 2,
          atMs: 1796032205500,
          kind: 'STOP_TRIGGERED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: {
            ownedQty: 4,
            bCurrentCents: 308,
            bEntryCents: 316,
            bCurrentPerContractCents: 77,
            bEntryPerContractCents: 79,
          },
        },
        {
          seq: 3,
          atMs: 1796032205500,
          kind: 'COMMAND_EMITTED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: { commandId: 'cmd-2', type: 'PLACE_ORDER', orderId: 'KXNBA-LAL-YES-S-1' },
        },
        {
          seq: 4,
          atMs: 1796032205500,
          kind: 'FILL_APPLIED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: { orderId: 'KXNBA-LAL-YES-S-1', side: 'SELL', qty: 2, priceCents: 75, feeCents: 2 },
        },
        {
          seq: 5,
          atMs: 1796032206000,
          kind: 'COMMAND_EMITTED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: { commandId: 'cmd-3', type: 'CANCEL_ORDER', orderId: 'KXNBA-LAL-YES-B-2' },
        },
      ],
    };

    render(<StatusPanel snapshot={snapshot} />);

    const audit = within(screen.getByRole('region', { name: 'Recent Audit (5)' }));
    expect(audit.getByText('BUY ORDER')).toBeTruthy();
    expect(audit.getByText('STOP LOSS FIRED')).toBeTruthy();
    expect(audit.getByText('SELL ATTEMPT')).toBeTruthy();
    expect(audit.getByText('SELL FILLED')).toBeTruthy();
    expect(audit.getByText('CANCEL ORDER')).toBeTruthy();
  });

  it('shows armed-to-crossing price transitions and stop comparisons clearly', () => {
    const base = loadSample();
    const snapshot: Snapshot = {
      ...base,
      recentAudit: [
        {
          seq: 1,
          atMs: 1796032203200,
          kind: 'ARMED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: { priceCents: 78, renewed: false },
        },
        {
          seq: 2,
          atMs: 1796032203500,
          kind: 'CROSSING',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: { priceCents: 80 },
        },
        {
          seq: 3,
          atMs: 1796032205500,
          kind: 'STOP_TRIGGERED',
          target: 'PRODUCTION',
          ticker: 'KXNBA-LAL-YES',
          detail: {
            ownedQty: 4,
            bCurrentCents: 308,
            bEntryCents: 316,
            bCurrentPerContractCents: 77,
            bEntryPerContractCents: 79,
          },
        },
      ],
    };

    render(<StatusPanel snapshot={snapshot} />);

    const audit = within(screen.getByRole('region', { name: 'Recent Audit (3)' }));
    expect(audit.getByText('armed @ $0.78 (<= $0.79)')).toBeTruthy();
    expect(audit.getByText('crossed $0.78 -> $0.80 (>= $0.80)')).toBeTruthy();
    expect(audit.getByText('qty 4 · bid $0.77 < entry $0.79 ($3.08 < $3.16)')).toBeTruthy();
  });
});

describe('App', () => {
  it('shows an error for an invalid snapshot', async () => {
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
    expect(screen.getByText('Simulation only. No real trading.')).toBeTruthy();
  });

  it('confirms snapshot upload via SweetAlert2 and has no control buttons', async () => {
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

    expect(container.querySelectorAll('button')).toHaveLength(0);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    const updated = { ...sample, mode: 'DEMO' as const };
    const file = new File([JSON.stringify(updated)], 'custom.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', {
      value: async () => JSON.stringify(updated),
    });

    // canceling keeps the error state and does not load DEMO
    fireEvent.change(fileInput, { target: { files: [file] } });
    const cancelBtn = await screen.findByRole('button', { name: 'Cancel' });
    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByText('Load snapshot JSON?')).toBeNull();
    });
    expect(screen.queryByText('DEMO')).toBeNull();

    // confirming loads the uploaded snapshot
    fireEvent.change(fileInput, { target: { files: [file] } });
    const confirmBtn = await screen.findByRole('button', { name: 'Load snapshot' });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByText('DEMO')).toBeTruthy();
    });
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
});
