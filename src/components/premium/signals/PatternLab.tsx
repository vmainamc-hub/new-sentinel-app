import { useMemo, useState } from 'react';
import { engine, type EngineSnapshot } from './engine';
import { toRuns } from './entry-runs';
import {
    type Condition,
    FEATURE_NAMES,
    findStrategy,
    forward,
    labelRuns,
    MIN_SIGNALS,
    RECOVERY_RUNS,
    recoveryScore,
    type Row,
    RUNS,
    type Score,
    score,
    type Side,
    toCsv,
} from './pattern';

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const SHOWN_RUNS = 30;

const describe = (conditions: Condition[]) => conditions.map(c => `${FEATURE_NAMES[c.key]}: ${c.value}`).join(' + ');
const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : '–');
const result = (s: Score) =>
    `${s.signals} load signals, won ${pct(s.wins, s.runs)} of runs (fair ${pct(s.expected, s.runs)})`;

const share = (list: number[], digit: number) =>
    list.length ? (list.filter(d => d === digit).length / list.length) * 100 : 0;

const Watch = ({ snap }: { snap: EngineSnapshot }) => {
    const [symbol, setSymbol] = useState('');
    const card = snap.cards.find(c => c.symbol === symbol) ?? snap.cards[0];
    if (!card) return null;
    const digits = engine.digits(card.symbol);
    const winners = card.lead?.winners;
    const tone = (d: number) => (winners ? (winners.includes(d) ? 'win' : 'loss') : 'flat');
    // Pair from a fixed point in the market's history so runs do not re-pair on every tick.
    const runs = toRuns(digits.slice(engine.pairOffset(card.symbol))).slice(-SHOWN_RUNS);
    const open = (digits.length - engine.pairOffset(card.symbol)) % 2 === 1 ? digits[digits.length - 1] : null;

    return (
        <section className='sg__record'>
            <h2>Watch the digits</h2>
            <label className='sg__pick'>
                Market
                <select value={card.symbol} onChange={e => setSymbol(e.target.value)}>
                    {snap.cards.map(c => (
                        <option key={c.symbol} value={c.symbol}>
                            {c.name}
                        </option>
                    ))}
                </select>
            </label>
            <p>
                Runs, oldest first: opening digit then closing digit. Coloured for{' '}
                {card.lead?.label ?? 'no contract yet'}.
            </p>
            <div className='sg__runs'>
                {runs.map(([a, b], i) => (
                    <span key={i} className={`sg__run sg__run--${tone(b)}`}>
                        {a}
                        <b>{b}</b>
                    </span>
                ))}
                {open !== null && (
                    <span className='sg__run'>
                        {open}
                        <b>…</b>
                    </span>
                )}
            </div>
            <p>Share of each digit in the last 100 ticks (bar) and last 1,000 (number below).</p>
            <div className='sg__bars'>
                {DIGITS.map(d => {
                    const now = share(digits.slice(-100), d);
                    return (
                        <div key={d} className={`sg__col sg__col--${tone(d)}`}>
                            <small>{Math.round(now)}%</small>
                            <i style={{ height: `${Math.min(now * 3, 60)}px` }} />
                            <b>{d}</b>
                            <small>{share(digits, d).toFixed(1)}</small>
                        </div>
                    );
                })}
            </div>
        </section>
    );
};

const Recorded = ({ row, name }: { row: Row; name: string }) => (
    <li>
        <span>
            {name} · {row.features.contract} · {row.features.status}
        </span>
        <span className='sg__next'>
            {!row.entered
                ? `waiting for ${row.entryDigit}`
                : labelRuns(row).map((run, i) => {
                      // A recovery is coloured for the same-side recovery contract; the download has both.
                      const won = run.recovery ? (row.side === 'OVER' ? run.over3 : run.under6) : run.won;
                      return (
                          <span
                              key={i}
                              className={`sg__run sg__run--${won ? 'win' : 'loss'}${run.recovery ? ' sg__run--recovery' : ''}`}
                          >
                              {run.recovery ? <small>R{run.recovery}</small> : null}
                              {run.open}
                              <b>{run.close}</b>
                          </span>
                      );
                  })}
        </span>
    </li>
);

const PatternLab = ({ snap }: { snap: EngineSnapshot }) => {
    const rows = snap.journal;
    // Searching thousands of records is slow, so it runs only when asked.
    const [findings, setFindings] = useState<Array<ReturnType<typeof findStrategy>>>([]);
    const study = () => setFindings((['OVER', 'UNDER'] as const).map(side => findStrategy(rows, side)));
    const name = (symbol: string) => snap.cards.find(c => c.symbol === symbol)?.name ?? symbol;
    // The table is redrawn every 25 records, not on every tick.
    const batch = rows.length < 100 ? rows.length : Math.floor(rows.length / 25);
    const groups = useMemo(
        () =>
            (['status', 'entryDigit', 'recentWinners', 'losingDigits', 'guard', 'speed'] as const).map(key => ({
                key,
                values: [...new Set(rows.map(r => r.features[key]))].sort().map(value => ({
                    value,
                    sides: (['OVER', 'UNDER'] as const).map(side =>
                        score(rows.filter(r => r.side === side && r.features[key] === value))
                    ),
                })),
            })),
        [batch] // eslint-disable-line react-hooks/exhaustive-deps
    );

    const download = () => {
        const url = URL.createObjectURL(new Blob([toCsv(rows)], { type: 'text/csv' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `signal-patterns-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Some phone browsers read the file after the click returns.
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    return (
        <>
            <Watch snap={snap} />

            <section className='sg__record'>
                <h2>Study the load signals</h2>
                <p>
                    {rows.length} load signals saved. After a card&apos;s Load button appears, the lab waits for the
                    entry digit, then records {RUNS} signal runs. Run 1 opens on the entry digit. After a losing run,
                    the next {RECOVERY_RUNS} runs are recorded as recoveries (R1 to R{RECOVERY_RUNS}, dashed) on top of
                    the {RUNS}. Keep the Signals page open to collect more.
                </p>
                {(['OVER', 'UNDER'] as const).map(side => {
                    const r = recoveryScore(rows.filter(row => row.side === side));
                    return r.runs ? (
                        <p key={side}>
                            {side === 'OVER' ? 'Over' : 'Under'} signals, {r.runs} recovery runs: Over 3 won{' '}
                            {pct(r.over3, r.runs)}, Under 6 won {pct(r.under6, r.runs)} (fair 60% each).
                        </p>
                    ) : null;
                })}
                <div className='sg__tabs'>
                    <button type='button' disabled={!rows.length} onClick={download}>
                        Download all data (CSV)
                    </button>
                    <button
                        type='button'
                        disabled={!rows.length}
                        onClick={() => window.confirm('Delete every recorded load signal?') && engine.clearJournal()}
                    >
                        Clear records
                    </button>
                </div>
                {rows.length > 0 && (
                    <div className='sg__scroll'>
                        <table className='sg__table'>
                            <thead>
                                <tr>
                                    <th>When the load signal had</th>
                                    <th>Over: runs won</th>
                                    <th>Under: runs won</th>
                                </tr>
                            </thead>
                            <tbody>
                                {groups.flatMap(g =>
                                    g.values.map(v => (
                                        <tr key={`${g.key}${v.value}`}>
                                            <td>
                                                {FEATURE_NAMES[g.key]}: {v.value}
                                            </td>
                                            {v.sides.map((s, i) => (
                                                <td key={i}>
                                                    {s.runs
                                                        ? `${pct(s.wins, s.runs)} vs fair ${pct(s.expected, s.runs)} (${s.signals})`
                                                        : '–'}
                                                </td>
                                            ))}
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                )}
            </section>

            <section className='sg__record'>
                <h2>Being recorded now</h2>
                <ul>
                    {snap.recording.map(row => (
                        <Recorded key={row.symbol} row={row} name={name(row.symbol)} />
                    ))}
                </ul>
                <h2>Last saved</h2>
                <ul>
                    {rows
                        .slice(-10)
                        .reverse()
                        .map(row => (
                            <Recorded key={`${row.symbol}${row.at}`} row={row} name={name(row.symbol)} />
                        ))}
                </ul>
            </section>

            <section className='sg__record'>
                <h2>Strategy</h2>
                <button type='button' onClick={study}>
                    Search for a strategy
                </button>
                {(['OVER', 'UNDER'] as const).map((side: Side, i) => {
                    const found = findings[i];
                    const saved = snap.strategies.find(s => s.side === side);
                    const count = rows.filter(r => r.side === side).length;
                    const live = saved ? forward(rows, saved) : null;
                    return (
                        <div key={side} className='sg__strategy'>
                            <h3>{side === 'OVER' ? 'Over' : 'Under'}</h3>
                            {!found ? (
                                <p>
                                    {count < MIN_SIGNALS
                                        ? `Needs ${MIN_SIGNALS} load signals; has ${count}.`
                                        : findings.length
                                          ? 'Nothing has done better than fair yet.'
                                          : 'Not searched yet.'}
                                </p>
                            ) : (
                                <>
                                    <p>Best on older signals: {describe(found.conditions)}</p>
                                    <p>Found on: {result(found.found)}</p>
                                    <p>Checked on newer signals: {result(found.check)}</p>
                                    <b className={found.holds ? 'sg__state--ready' : 'sg__state--blocked'}>
                                        {found.holds ? 'Held up on unseen signals' : 'Did not hold up: do not trade it'}
                                    </b>
                                    {found.holds && (
                                        <button
                                            type='button'
                                            onClick={() =>
                                                engine.saveStrategy({
                                                    side,
                                                    conditions: found.conditions,
                                                    savedAt: Date.now(),
                                                })
                                            }
                                        >
                                            Save as my {side === 'OVER' ? 'Over' : 'Under'} strategy
                                        </button>
                                    )}
                                </>
                            )}
                            {saved && live && (
                                <>
                                    <p>Saved: {describe(saved.conditions)}</p>
                                    <p>Since saving: {live.signals ? result(live) : 'no matching load signal yet'}</p>
                                    <button type='button' onClick={() => engine.removeStrategy(side)}>
                                        Remove
                                    </button>
                                </>
                            )}
                        </div>
                    );
                })}
                <p className='sg__muted'>
                    Searching many conditions will always turn up some that looked good by luck. Only the figures on
                    unseen signals and since saving say anything, and random digits can pass those by luck too.
                </p>
            </section>
        </>
    );
};

export default PatternLab;
