import React, { useState, useSyncExternalStore } from 'react';
import { clearResultsLog, getResultsLog, resultsCsv, subscribeResultsLog, tally } from './oracle/results-log';

// Oracle's results log: read-only, folded away under the settings until it is opened.
const ARROW = { RISING: '▲', FALLING: '▼', FLAT: '▬' };
const when = at => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const money = n => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;
const summary = t => (t.trades ? `${t.wins}W ${t.losses}L · ${Math.round((t.wins / t.trades) * 100)}%` : 'no result yet');

const download = records => {
  const url = URL.createObjectURL(new Blob([resultsCsv(records)], { type: 'text/csv' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'oracle-results.csv';
  link.click();
  URL.revokeObjectURL(url);
};

const SignalRow = ({ signal }) => {
  const real = tally(signal.runs.filter(r => !r.paper));
  const paper = tally(signal.runs.filter(r => r.paper));
  const firstEntry = signal.runs.find(r => r.entryDigit !== null)?.entryDigit ?? null;
  return (
    <details className="or-log-signal">
      <summary>
        <strong>{signal.name} · {signal.contract}</strong>
        <span>{signal.strength.toFixed(0)}% {signal.tier === 'STRONG' ? 'strong' : 'best available'} · {when(signal.at)}</span>
        <span>
          {signal.runs.length} run{signal.runs.length === 1 ? '' : 's'}
          {real.trades > 0 && ` · ${summary(real)} · ${money(real.profit)}`}
          {paper.trades > 0 && ` · paper ${summary(paper)}`}
        </span>
      </summary>
      <div className="or-log-scroll">
        <table>
          <thead>
            <tr><th>#</th><th>Contract</th><th>Entry digit</th><th>Exit digit</th><th>Stake</th><th>Result</th></tr>
          </thead>
          <tbody>
            {signal.runs.map((r, i) => (
              <tr key={r.id} className={r.won === null ? '' : r.won ? 'is-won' : 'is-lost'}>
                <td>{i + 1}</td>
                <td>{r.contract}{r.paper ? ' (paper)' : ''}</td>
                <td>{r.entryDigit ?? (firstEntry !== null ? `after ${firstEntry}` : 'none')}</td>
                <td>{r.exitDigit ?? '-'}</td>
                <td>{r.paper || r.stake === null ? '-' : r.stake.toFixed(2)}</td>
                <td>{r.won === null ? 'open' : r.paper ? (r.won ? 'won' : 'lost') : money(r.profit ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="or-log-meta">
        Losing-digit risk: {signal.risk ?? '-'} · Suggested entry digit: {signal.suggestedEntry ?? 'none'}
      </p>
      {signal.digits.length > 0 && (
        <p className="or-log-meta">
          {signal.digits.map(d => `${d.digit}: ${d.pct.toFixed(1)}%${ARROW[d.move]} ${d.side === 'win' ? 'wins' : 'loses'}`).join(' · ')}
        </p>
      )}
      <details className="or-why">
        <summary>Signal checks</summary>
        <ul className="or-checks">
          {signal.checks.map(c => (
            <li key={c.label} className={c.ok ? 'is-ok' : 'is-fail'}>
              <span className="or-check-mark">{c.ok ? '✓' : '✕'}</span>
              <span className="or-check-text">{c.label}<small>{c.detail}</small></span>
            </li>
          ))}
        </ul>
      </details>
    </details>
  );
};

const ResultsLog = () => {
  const records = useSyncExternalStore(subscribeResultsLog, getResultsLog);
  const [open, setOpen] = useState(false);
  const runs = records.flatMap(s => s.runs);
  const real = tally(runs.filter(r => !r.paper));
  const paper = tally(runs.filter(r => r.paper));

  return (
    <details className="or-card or-log" onToggle={e => e.target === e.currentTarget && setOpen(e.currentTarget.open)}>
      <summary className="or-log-title">Results log ({records.length} signal{records.length === 1 ? '' : 's'})</summary>
      {open && (records.length === 0 ? (
        <p className="or-log-meta">Signals appear here once they have been traded.</p>
      ) : (
        <>
          <p className="or-log-total">
            Real: {summary(real)}{real.trades > 0 ? ` · ${money(real.profit)}` : ''}
            {paper.trades > 0 ? ` | Paper: ${summary(paper)}` : ''}
          </p>
          <div className="or-log-actions">
            <button type="button" className="or-btn" onClick={() => download(records)}>Export CSV</button>
            <button type="button" className="or-btn" onClick={() => window.confirm('Delete the whole results log?') && clearResultsLog()}>Clear log</button>
          </div>
          {records.map(s => <SignalRow key={s.id} signal={s} />)}
        </>
      ))}
    </details>
  );
};

export default ResultsLog;
