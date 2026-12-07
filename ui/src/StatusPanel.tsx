// Pure read-only status panel displaying mode, flags, cash/baseline, quota/slots, positions, orders, blocks, and audit.
import type { AuditEntry, Snapshot } from '../../src/types.js';
import { formatCents, formatPerContractCents, formatUtcIso } from './snapshot.js';

export interface StatusPanelProps {
  snapshot: Snapshot;
}

const MAX_AUDIT_ENTRIES = 50;

const CENTS_KEYS = new Set([
  'priceCents',
  'limitPriceCents',
  'reservationCents',
  'bEntryCents',
  'bCurrentCents',
  'feeCents',
  'releasedCents',
  'lossCents',
  'haltAtCents',
]);

function auditActionTag(
  entry: AuditEntry,
): { label: string; tone: 'badge-ok' | 'badge-danger' | 'badge-warn' } | null {
  if (entry.kind === 'STOP_TRIGGERED') return { label: 'STOP LOSS FIRED', tone: 'badge-danger' };
  if (entry.kind === 'EXIT_BLOCKED') return { label: 'SELL WAITING', tone: 'badge-warn' };
  if (entry.kind === 'POSITION_CLOSED') return { label: 'EXITED POSITION', tone: 'badge-ok' };
  if (entry.kind === 'RISK_HALTED') return { label: 'RISK HALT', tone: 'badge-danger' };
  if (entry.kind === 'ENTRY_ADMITTED') return { label: 'BUY ADMITTED', tone: 'badge-ok' };
  if (entry.kind === 'FILL_APPLIED') {
    if (entry.detail?.side === 'BUY') return { label: 'BUY FILLED', tone: 'badge-ok' };
    if (entry.detail?.side === 'SELL') return { label: 'SELL FILLED', tone: 'badge-danger' };
  }
  if (entry.kind === 'COMMAND_EMITTED') {
    if (entry.detail?.type === 'CANCEL_ORDER') return { label: 'CANCEL ORDER', tone: 'badge-warn' };
    if (typeof entry.detail?.orderId === 'string') {
      if (/-B-\d+$/.test(entry.detail.orderId)) return { label: 'BUY ORDER', tone: 'badge-ok' };
      if (/-S-\d+$/.test(entry.detail.orderId)) return { label: 'SELL ATTEMPT', tone: 'badge-danger' };
    }
  }
  return null;
}

function formatAuditDetail(entry: AuditEntry, prevArmedPriceCents?: number): string {
  const detail = entry.detail;
  if (!detail) return '-';

  if (entry.kind === 'ARMED' && typeof detail.priceCents === 'number') {
    const parts = [`armed @ ${formatCents(detail.priceCents)} (<= $0.79)`];
    if (detail.renewed === true) parts.push('renewed');
    if (typeof detail.armedUntilMs === 'number') {
      parts.push(`until ${formatUtcIso(detail.armedUntilMs)}`);
    }
    return parts.join(' · ');
  }

  if (entry.kind === 'CROSSING' && typeof detail.priceCents === 'number') {
    const from = prevArmedPriceCents !== undefined ? `${formatCents(prevArmedPriceCents)} ` : '';
    return `crossed ${from}-> ${formatCents(detail.priceCents)} (>= $0.80)`;
  }

  if (
    entry.kind === 'STOP_TRIGGERED' &&
    typeof detail.ownedQty === 'number' &&
    typeof detail.bCurrentCents === 'number' &&
    typeof detail.bEntryCents === 'number'
  ) {
    const currPer =
      typeof detail.bCurrentPerContractCents === 'number'
        ? formatPerContractCents(detail.bCurrentPerContractCents)
        : formatCents(detail.bCurrentCents);
    const entryPer =
      typeof detail.bEntryPerContractCents === 'number'
        ? formatPerContractCents(detail.bEntryPerContractCents)
        : formatCents(detail.bEntryCents);
    return `qty ${detail.ownedQty} · bid ${currPer} < entry ${entryPer} (${formatCents(detail.bCurrentCents)} < ${formatCents(detail.bEntryCents)})`;
  }

  if (
    entry.kind === 'ENTRY_ADMITTED' &&
    typeof detail.orderId === 'string' &&
    typeof detail.qty === 'number' &&
    typeof detail.limitPriceCents === 'number' &&
    typeof detail.reservationCents === 'number' &&
    typeof detail.bEntryCents === 'number'
  ) {
    return `${detail.orderId} · qty ${detail.qty} @ ${formatCents(detail.limitPriceCents)} · reserved ${formatCents(detail.reservationCents)} · stop ${formatCents(detail.bEntryCents)}`;
  }

  if (
    entry.kind === 'FILL_APPLIED' &&
    typeof detail.orderId === 'string' &&
    typeof detail.qty === 'number' &&
    typeof detail.priceCents === 'number' &&
    typeof detail.feeCents === 'number'
  ) {
    return `${detail.orderId} · ${detail.qty} @ ${formatCents(detail.priceCents)} (fee ${formatCents(detail.feeCents)})`;
  }

  if (
    entry.kind === 'LOSS_EVALUATED' &&
    typeof detail.lossCents === 'number' &&
    typeof detail.haltAtCents === 'number'
  ) {
    return `loss ${formatCents(detail.lossCents)} / halt ${formatCents(detail.haltAtCents)}`;
  }

  if (typeof detail.detail === 'string' && Object.keys(detail).length === 1) {
    return detail.detail;
  }
  if (typeof detail.from === 'string' && typeof detail.to === 'string') {
    return `${detail.from} -> ${detail.to}`;
  }

  const parts: string[] = [];
  for (const [key, val] of Object.entries(detail)) {
    if (val === undefined) continue;
    if (CENTS_KEYS.has(key) && typeof val === 'number' && Number.isSafeInteger(val)) {
      parts.push(`${key.replace(/Cents$/, '')}: ${formatCents(val)}`);
    } else if (key.endsWith('Ms') && typeof val === 'number' && Number.isSafeInteger(val)) {
      parts.push(`${key.replace(/Ms$/, '')}: ${formatUtcIso(val)}`);
    } else if (typeof val === 'object' && val !== null) {
      parts.push(`${key}: ${JSON.stringify(val)}`);
    } else {
      parts.push(`${key}: ${String(val)}`);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : '-';
}

export function StatusPanel({ snapshot }: StatusPanelProps) {
  const recentAudit = snapshot.recentAudit.slice(-MAX_AUDIT_ENTRIES);
  const lastArmedPriceByTicker = new Map<string, number>();
  const auditRows = recentAudit.map((entry) => {
    const prevArmed = entry.ticker ? lastArmedPriceByTicker.get(entry.ticker) : undefined;
    if (entry.kind === 'ARMED' && entry.ticker && typeof entry.detail?.priceCents === 'number') {
      lastArmedPriceByTicker.set(entry.ticker, entry.detail.priceCents);
    } else if (entry.kind === 'CROSSING' && entry.ticker) {
      lastArmedPriceByTicker.delete(entry.ticker);
    }
    return {
      entry,
      tag: auditActionTag(entry),
      detailText: formatAuditDetail(entry, prevArmed),
    };
  });
  const dailyLossLabel =
    snapshot.dailyLoss.lossCents === null
      ? 'not evaluated'
      : formatCents(snapshot.dailyLoss.lossCents);

  return (
    <div className="panel">
      <div className="sim-banner" role="note">
        Simulation only. No real trading.
      </div>

      {snapshot.riskHalted && (
        <div className="halt-banner" role="alert">
          Risk halt active: daily loss limit reached; new buys remain blocked for this UTC day.
        </div>
      )}

      <section className="summary-grid" aria-label="Engine summary">
        <div className="card">
          <div className="card-label">Mode &amp; Safety Flags</div>
          <div className="card-value mono">{snapshot.mode}</div>
          <div className="flags">
            <span className={`badge ${snapshot.riskHalted ? 'badge-danger' : 'badge-ok'}`}>
              RISK_HALTED: {snapshot.riskHalted ? 'ACTIVE' : 'CLEAR'}
            </span>
            <span className={`badge ${snapshot.recoveryHold ? 'badge-warn' : 'badge-ok'}`}>
              Recovery hold: {snapshot.recoveryHold ? 'ACTIVE' : 'CLEAR'}
            </span>
          </div>
          <div className="card-sub mono">
            Snapshot: {formatUtcIso(snapshot.generatedAtMs)}
          </div>
          {snapshot.dayUtc && (
            <div className="card-sub mono">
              Day (UTC): {snapshot.dayUtc} · fixed stop · frozen D
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-label">Cash &amp; Reservations</div>
          <dl className="kv-list">
            <div>
              <dt>Cash</dt>
              <dd className="mono">{formatCents(snapshot.cash.cashCents)}</dd>
            </div>
            <div>
              <dt>Reserved</dt>
              <dd className="mono">{formatCents(snapshot.cash.reservedCents)}</dd>
            </div>
            <div>
              <dt>Free cash</dt>
              <dd className="mono">{formatCents(snapshot.cash.freeCashCents)}</dd>
            </div>
          </dl>
        </div>

        <div className="card">
          <div className="card-label">Buy Quota &amp; Activity</div>
          <div className="card-value mono">
            {snapshot.quota.filledBuysToday} / {snapshot.quota.max}
          </div>
          <div className="card-sub">
            Pending entry slots: <span className="mono">{snapshot.quota.pendingEntrySlots}</span>
          </div>
          {snapshot.slots && (
            <div className="card-sub">
              Position slots:{' '}
              <span className="mono">
                {snapshot.slots.activeContracts} / {snapshot.slots.max}
              </span>
            </div>
          )}
          {snapshot.exits && (
            <div className="card-sub">
              Filled sell orders / round trips:{' '}
              <span className="mono">
                {snapshot.exits.filledSellOrders} / {snapshot.exits.completedRoundTrips}
              </span>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-label">Exposure &amp; Daily Loss</div>
          <dl className="kv-list">
            <div>
              <dt>Exposure</dt>
              <dd className="mono">
                {formatCents(snapshot.exposure.totalCents)} /{' '}
                {formatCents(snapshot.exposure.capCents)}
              </dd>
            </div>
            {snapshot.baseline && (
              <div>
                <dt>Per-game cap</dt>
                <dd className="mono">{formatCents(snapshot.baseline.perGameExposureCapCents)}</dd>
              </div>
            )}
            <div>
              <dt>Daily loss</dt>
              <dd className="mono">{dailyLossLabel}</dd>
            </div>
            <div>
              <dt>Halt threshold</dt>
              <dd className="mono">{formatCents(snapshot.dailyLoss.haltAtCents)}</dd>
            </div>
          </dl>
        </div>

        {snapshot.baseline && (
          <div className="card">
            <div className="card-label">Daily Baseline (Frozen)</div>
            <dl className="kv-list">
              <div>
                <dt>Opening D</dt>
                <dd className="mono">{formatCents(snapshot.baseline.openingCashCents)}</dd>
              </div>
              <div>
                <dt>1% buy max</dt>
                <dd className="mono">{formatCents(snapshot.baseline.maxBuyDebitCents)}</dd>
              </div>
              <div>
                <dt>Opening E0</dt>
                <dd className="mono">{formatCents(snapshot.baseline.openingEquityCents)}</dd>
              </div>
              <div>
                <dt>Gross spend</dt>
                <dd className="mono">
                  {formatCents(snapshot.baseline.grossBuySpendTodayCents)} /{' '}
                  {formatCents(snapshot.baseline.dailyGrossBuySpendCapCents)}
                </dd>
              </div>
            </dl>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="positions-heading">
        <h2 id="positions-heading">Positions ({snapshot.positions.length})</h2>
        {snapshot.positions.length === 0 ? (
          <p className="empty">No open positions.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Ticker</th>
                  <th>Game</th>
                  <th>Held Qty</th>
                  <th>Entry Cost</th>
                  <th>Entry Fees</th>
                  <th>Stop Ref (B_entry)</th>
                  <th>Stop Total</th>
                  <th>Exit State</th>
                  <th>Latched</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.positions.map((pos) => (
                  <tr key={pos.ticker}>
                    <td className="mono">{pos.ticker}</td>
                    <td className="mono">{pos.gameId}</td>
                    <td className="mono num">{pos.ownedQty}</td>
                    <td className="mono num">{formatCents(pos.entryCostCents)}</td>
                    <td className="mono num">{formatCents(pos.entryFeesCents)}</td>
                    <td className="mono num">{formatPerContractCents(pos.stopReferencePerContractCents)}</td>
                    <td className="mono num">{formatCents(pos.stopReferenceTotalCents)}</td>
                    <td className="mono">{pos.exitState}</td>
                    <td>{pos.exitLatched ? 'yes' : 'no'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="orders-heading">
        <h2 id="orders-heading">Open Orders ({snapshot.openOrders.length})</h2>
        {snapshot.openOrders.length === 0 ? (
          <p className="empty">No open orders.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Order ID</th>
                  <th>Ticker</th>
                  <th>Side</th>
                  <th>Qty</th>
                  <th>Filled</th>
                  <th>Limit</th>
                  <th>Status</th>
                  <th>Reservation</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.openOrders.map((ord) => (
                  <tr key={ord.orderId}>
                    <td className="mono">{ord.orderId}</td>
                    <td className="mono">{ord.ticker}</td>
                    <td className="mono">{ord.side}</td>
                    <td className="mono num">{ord.qty}</td>
                    <td className="mono num">{ord.filledQty}</td>
                    <td className="mono num">{formatCents(ord.limitPriceCents)}</td>
                    <td className="mono">{ord.status}</td>
                    <td className="mono num">{formatCents(ord.reservationCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="blocks-heading">
        <h2 id="blocks-heading">Entry-Block Reasons ({snapshot.entryBlocks.length})</h2>
        {snapshot.entryBlocks.length === 0 ? (
          <p className="empty">No entry or exit blocks recorded.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Ticker</th>
                  <th>Reason</th>
                  <th>Detail</th>
                  <th>Time (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.entryBlocks.map((blk, idx) => (
                  <tr key={`${blk.ticker}-${blk.atMs}-${idx}`}>
                    <td className="mono">{blk.ticker}</td>
                    <td className="mono">{blk.reason}</td>
                    <td>{blk.detail}</td>
                    <td className="mono">{formatUtcIso(blk.atMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="audit-heading">
        <h2 id="audit-heading">Recent Audit ({recentAudit.length})</h2>
        {recentAudit.length === 0 ? (
          <p className="empty">No audit entries.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Seq</th>
                  <th>Time (UTC)</th>
                  <th>Action</th>
                  <th>Kind</th>
                  <th>Target</th>
                  <th>Ticker</th>
                  <th>Reason</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {auditRows.map(({ entry, tag, detailText }) => (
                  <tr key={entry.seq}>
                    <td className="mono num">{entry.seq}</td>
                    <td className="mono">{formatUtcIso(entry.atMs)}</td>
                    <td className="mono">
                      {tag ? <span className={`badge ${tag.tone}`}>{tag.label}</span> : '-'}
                    </td>
                    <td className="mono">{entry.kind}</td>
                    <td className="mono">{entry.target}</td>
                    <td className="mono">{entry.ticker ?? '-'}</td>
                    <td className="mono">{entry.reason ?? '-'}</td>
                    <td className="mono">{detailText}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
