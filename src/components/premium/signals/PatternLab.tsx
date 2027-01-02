import { useMemo, useState } from 'react';
import { engine, type EngineSnapshot } from './engine';
import { ENTRY_RUNS, toRuns } from './entry-runs';
import {
    type Condition,
    FEATURE_NAMES,
    findStrategy,
    forward,
    MIN_SIGNALS,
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
    `${s.signals} signals, won ${pct(s.wins, s.runs)} of runs (fair ${pct(s.expected, s.runs)})`;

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

const PatternLab = ({ snap }: { snap: EngineSnapshot }) => {
    const rows = snap.journal;
    const findings = useMemo(() => (['OVER', 'UNDER'] as const).map(side => findStrategy(rows, side)), [rows]);
    const groups = useMemo(
        () =>
            (['entryDigit', 'recentWinners', 'losingDigits', 'guard', 'speed'] as const).map(key => ({
                key,
                values: [...new Set(rows.map(r => r.features[key]))].sort().map(value => ({
                    value,
                    sides: (['OVER', 'UNDER'] as const).map(side =>
                        score(rows.filter(r => r.side === side && r.features[key] === value))
                    ),
                })),
            })),
        [rows]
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
                <h2>Study the signals</h2>
                <p>
                    {rows.length} signals recorded, each followed for {ENTRY_RUNS} runs from its entry digit. Keep the
                    Signals page open to collect more.
                </p>
                <div className='sg__tabs'>
                    <button type='button' disabled={!rows.length} onClick={download}>
                        Download all data (CSV)
                    </button>
                    <button
                        type='button'
                        disabled={!rows.length}
                        onClick={() => window.confirm('Delete every recorded signal?') && engine.clearJournal()}
                    >
                        Clear records
                    </button>
                </div>
                {rows.length > 0 && (
                    <div className='sg__scroll'>
                        <table className='sg__table'>
                            <thead>
                                <tr>
                                    <th>When the signal had</th>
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
                <h2>Strategy</h2>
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
                                        ? `Needs ${MIN_SIGNALS} recorded signals; has ${count}.`
                                        : 'Nothing has done better than fair yet.'}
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
                                    <p>Since saving: {live.signals ? result(live) : 'no matching signal yet'}</p>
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
