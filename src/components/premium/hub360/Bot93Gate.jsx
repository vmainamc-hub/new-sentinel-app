import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { bot93Monitor, saveMinScore } from './bot93-monitor';
import './Bot93Gate.css';

const LOAD_EVENT = 'apex:load-bot93';
const STATE_RANK = { FAVOURABLE: 0, NEUTRAL: 1, COLLECTING: 2, HOSTILE: 3 };
const STATE_LABEL = { FAVOURABLE: 'FAVOURS', NEUTRAL: 'NEUTRAL', HOSTILE: 'WARNING', COLLECTING: 'COLLECTING' };
const VERDICT_TEXT = {
    RUN: 'RUN BOT 93',
    WAIT: 'WAIT',
    'DO NOT RUN': 'DO NOT RUN',
    'WARMING UP': 'WARMING UP',
    'NO DATA': 'NO DATA',
};
const VERDICT_TONE = { RUN: 'run', WAIT: 'wait', 'DO NOT RUN': 'stop', 'WARMING UP': 'idle', 'NO DATA': 'idle' };

const pct = (value, digits = 1) => (value === null || value === undefined || Number.isNaN(value) ? '–' : `${Number(value).toFixed(digits)}%`);
const num = (value, digits = 0) => (value === null || value === undefined || Number.isNaN(value) ? '–' : Number(value).toFixed(digits));
const clock = t => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–');
const stamp = t => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
const span = ms => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '–';
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} days`;
};

const Spark = ({ points, field, max = 100, tone }) => {
    const rows = points.filter(point => point[field] !== null && point[field] !== undefined);
    if (rows.length < 2) return <div className='b93-spark b93-spark--empty'>history builds up while the app is open</div>;
    const w = 220;
    const h = 40;
    const path = rows.map((point, i) => `${i ? 'L' : 'M'}${((i / (rows.length - 1)) * w).toFixed(1)},${(h - (Math.min(max, point[field]) / max) * h).toFixed(1)}`).join(' ');
    return (
        <svg className={`b93-spark b93-spark--${tone}`} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio='none' role='img' aria-label={`${field} history`}>
            <path d={path} fill='none' strokeWidth='1.6' />
        </svg>
    );
};

const Bot93Gate = () => {
    const snap = useSyncExternalStore(bot93Monitor.subscribe, bot93Monitor.getSnapshot, bot93Monitor.getSnapshot);
    const [picked, setPicked] = useState(null);
    const [loadState, setLoadState] = useState({ busy: false, message: '' });
    const [minInput, setMinInput] = useState(() => String(snap?.minScorePct ?? 70));
    const [showAllEvents, setShowAllEvents] = useState(false);
    const [, tick] = useState(0);

    useEffect(() => {
        const id = setInterval(() => tick(n => n + 1), 1000);
        return () => clearInterval(id);
    }, []);

    const markets = snap?.markets ?? [];
    const verdict = snap?.verdict;
    const sorted = useMemo(
        () => [...markets].sort((a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || b.scorePct - a.scorePct),
        [markets]
    );
    const selected = markets.find(m => m.symbol === (picked ?? verdict?.best?.symbol)) ?? sorted[0] ?? null;

    // The most common reasons markets are flagged, so a WAIT or DO NOT RUN says why in plain words.
    const reasons = useMemo(() => {
        const tally = new Map();
        markets
            .filter(m => !m.stale && (m.state === 'HOSTILE' || m.state === 'NEUTRAL'))
            .forEach(m => {
                const failed = m.checks.filter(c => !c.passed);
                (m.state === 'HOSTILE' ? failed.filter(c => c.id !== 'score' && c.id !== 'regime') : failed.slice(0, 1)).forEach(c => tally.set(c.label, (tally.get(c.label) || 0) + 1));
            });
        return [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
    }, [markets]);

    if (!snap) return <div className='b93-gate'><p className='b93-muted'>Starting the Bot 93 monitor…</p></div>;

    const tone = VERDICT_TONE[verdict.state] ?? 'idle';
    const liveCount = markets.filter(m => !m.stale).length;
    const favourable = sorted.filter(m => m.state === 'FAVOURABLE' && !m.stale);

    const loadBot = () => {
        setLoadState({ busy: true, message: '' });
        window.dispatchEvent(
            new CustomEvent(LOAD_EVENT, {
                detail: { done: error => setLoadState({ busy: false, message: error ? `Could not load Bot 93: ${error}` : 'Bot 93 is loaded in the Bot Builder. Press Run there.' }) },
            })
        );
    };
    const applyMin = () => {
        const n = Number(minInput);
        if (Number.isFinite(n) && n >= 0 && n <= 100) saveMinScore(Math.round(n));
        else setMinInput(String(snap.minScorePct));
    };
    const events = showAllEvents ? snap.events : snap.events.slice(0, 8);

    return (
        <div className='b93-gate'>
            <header className='b93-head'>
                <div>
                    <div className='b93-eyebrow'>SIGNAL TOOLS</div>
                    <h2>Bot 93 Gate</h2>
                </div>
                <div className={`b93-feed b93-feed--${snap.feed}`} title='Markets delivering live ticks'>
                    <i /> {snap.feed === 'down' ? 'NO LIVE DATA' : snap.feed === 'connecting' ? 'CONNECTING' : `LIVE · ${liveCount}/${markets.length} MARKETS`} · updated {clock(snap.updatedAt)}
                </div>
            </header>

            {snap.sinceVisit && snap.sinceVisit.awayMs > 60000 && (
                <div className='b93-note'>
                    <div>
                        <strong>Since your last visit ({span(snap.sinceVisit.awayMs)} ago):</strong> the app was closed, so nothing was watched in that time. The last saved answer was{' '}
                        <b>{snap.sinceVisit.previousState ?? 'none'}</b>. Now: <b>{verdict.state}</b>.
                    </div>
                    <button type='button' className='b93-link' onClick={() => bot93Monitor.dismissSinceVisit()}>Dismiss</button>
                </div>
            )}

            <section className={`b93-verdict b93-verdict--${tone}`} aria-live='polite'>
                <div className='b93-verdict__main'>
                    <div className='b93-verdict__label'>{VERDICT_TEXT[verdict.state] ?? verdict.state}</div>
                    <p className='b93-verdict__sentence'>{verdict.sentence}</p>
                    <div className='b93-verdict__meta'>
                        {verdict.since ? `This answer has stood for ${span(Date.now() - verdict.since)}. ` : ''}
                        {verdict.pending ? `It may change to ${VERDICT_TEXT[verdict.pending] ?? verdict.pending} if that holds.` : ''}
                    </div>
                </div>
                <div className='b93-verdict__side'>
                    <div className='b93-counts'>
                        <span className='b93-count b93-count--good'><b>{verdict.counts.favourable}</b> favour</span>
                        <span className='b93-count'><b>{verdict.counts.neutral}</b> neutral</span>
                        <span className='b93-count b93-count--bad'><b>{verdict.counts.hostile}</b> warning</span>
                        {verdict.counts.collecting + verdict.counts.stale > 0 && <span className='b93-count b93-count--dim'><b>{verdict.counts.collecting + verdict.counts.stale}</b> not ready</span>}
                    </div>
                    <div className='b93-muted b93-small'>You can run it on any answer: it only buys on FAVOURS markets and waits otherwise.</div>
                    <button type='button' className='b93-btn' onClick={loadBot} disabled={loadState.busy}>
                        {loadState.busy ? 'Loading…' : 'Load Bot 93 into Bot Builder'}
                    </button>
                    {loadState.message && <div className='b93-muted b93-small'>{loadState.message}</div>}
                </div>
            </section>

            {verdict.state === 'RUN' && (
                <section className='b93-why'>
                    <h3>Markets that favour Bot 93 right now</h3>
                    <div className='b93-chips'>
                        {favourable.map(m => (
                            <button type='button' key={m.symbol} className='b93-chip b93-chip--good' onClick={() => setPicked(m.symbol)}>
                                {m.symbol} <b>{m.scorePct}%</b>{m.entryNow ? ' · entry now' : ''}
                            </button>
                        ))}
                    </div>
                    <p className='b93-muted b93-small'>Bot 93 only buys on a market marked FAVOURS that also meets its own entry rules.</p>
                </section>
            )}
            {verdict.state !== 'RUN' && reasons.length > 0 && (
                <section className='b93-why'>
                    <h3>Why</h3>
                    <ul>
                        {reasons.map(([label, count]) => <li key={label}><b>{count}</b> market{count > 1 ? 's' : ''} fail this check: {label}</li>)}
                    </ul>
                </section>
            )}

            <section>
                <h3 className='b93-h'>Markets</h3>
                <div className='b93-grid'>
                    {sorted.map(m => (
                        <button
                            type='button'
                            key={m.symbol}
                            className={`b93-market b93-market--${m.stale ? 'stale' : m.state.toLowerCase()} ${selected?.symbol === m.symbol ? 'is-selected' : ''}`}
                            onClick={() => setPicked(m.symbol)}
                        >
                            <div className='b93-market__top'><b>{m.symbol}</b><span>{m.stale ? 'NO TICKS' : STATE_LABEL[m.state]}</span></div>
                            <div className='b93-market__name'>{m.name}{m.tickSeconds ? ` · ${m.tickSeconds.toFixed(1)}s per tick` : ''}</div>
                            <div className='b93-market__row'><span>Score</span><b>{m.sample >= 1000 ? `${m.scorePct}%` : '–'}</b></div>
                            <div className='b93-market__row'><span>Danger</span><b>{m.danger === null || m.sample < 1000 ? '–' : `${m.danger}/100`}</b></div>
                            {m.sample < 1000 && <div className='b93-market__bar'><i style={{ width: `${Math.min(100, m.sample / 10)}%` }} /></div>}
                        </button>
                    ))}
                </div>
            </section>

            {selected && (
                <section className='b93-detail'>
                    <div className='b93-detail__head'>
                        <div>
                            <h3>{selected.symbol} <span className='b93-muted'>· {selected.name}</span></h3>
                            <div className='b93-muted b93-small'>{selected.stale ? 'No ticks for over 15 seconds. ' : ''}{selected.summary}</div>
                        </div>
                        <span className={`b93-pill b93-pill--${selected.state.toLowerCase()}`}>{STATE_LABEL[selected.state]}</span>
                    </div>

                    <div className='b93-cols'>
                        <div>
                            <h4>Is the market behaving?</h4>
                            {selected.checks.length === 0 ? <p className='b93-muted b93-small'>Needs {Math.max(0, 1000 - selected.sample)} more trades.</p> : (
                                <ul className='b93-checks'>
                                    {selected.checks.map(c => (
                                        <li key={c.id} className={c.passed ? 'is-pass' : 'is-fail'}>
                                            <span>{c.passed ? '✓' : '✕'}</span>
                                            <div>{c.label}<small>{c.detail}</small></div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                        <div>
                            <h4>Bot 93 score: {selected.sample >= 1000 ? `${selected.scorePct}%` : '–'} <small>(needs {snap.minScorePct}%)</small></h4>
                            <ul className='b93-checks'>
                                {selected.scoreParts.map(p => (
                                    <li key={p.id} className={p.passed ? 'is-pass' : 'is-fail'}>
                                        <span>{p.passed ? '✓' : '✕'}</span>
                                        <div>{p.label} <b>+{p.points}</b><small>{p.detail}</small></div>
                                    </li>
                                ))}
                            </ul>
                            <h4>Entry pattern</h4>
                            <p className='b93-small'>
                                <b>{selected.replay?.state ?? '–'}</b>
                                {selected.replay?.ready ? ` · losses seen ${selected.replay.losses}, wins in a row ${selected.replay.streak}, ticks waited ${selected.replay.wait}/20` : ''}
                            </p>
                            <p className='b93-muted b93-small'>The score is a rule-of-thumb score, not a chance of winning.</p>
                        </div>
                        <div>
                            <h4>State of the market</h4>
                            <dl className='b93-dl'>
                                <dt>Regime</dt><dd>{selected.regime}{selected.regimeSince ? ` · ${span(Date.now() - selected.regimeSince)}` : ''}{selected.regimePrev ? ` (was ${selected.regimePrev})` : ''}</dd>
                                <dt>Danger</dt><dd>{selected.danger === null ? '–' : `${selected.danger}/100`}</dd>
                                <dt>Fluctuation</dt><dd>{selected.fluctuation === null ? '–' : `${num(selected.fluctuation)}/100`}</dd>
                                <dt>Under 7 wins (last 300 trades)</dt><dd>{pct(selected.underRate === null ? null : selected.underRate * 100)}</dd>
                                <dt>Under 7 estimate</dt><dd>{selected.bayesian ? `${pct(selected.bayesian.mean)} (${pct(selected.bayesian.lower)}–${pct(selected.bayesian.upper)})` : '–'}</dd>
                                <dt>Entropy</dt><dd>{selected.entropy === null ? '–' : num(selected.entropy, 3)}</dd>
                                <dt>If Bot 93 enters recovery</dt><dd>{selected.recoveryWins === null ? '–' : `${selected.recoveryWins}/10 last digits under 6 (needs 5)`}</dd>
                            </dl>
                            <div className='b93-sparks'>
                                <div><small>Danger, recent history</small><Spark points={selected.history} field='danger' tone='bad' /></div>
                                <div><small>Bot 93 score, recent history</small><Spark points={selected.history} field='score' tone='good' /></div>
                            </div>
                        </div>
                    </div>

                    <h4>Six contracts, watched one tick at a time</h4>
                    <div className='b93-tablewrap'>
                        <table className='b93-table'>
                            <thead>
                                <tr><th>Contract</th><th>Trades</th><th>Won</th><th>Lost</th><th>Win rate</th><th>Last 100</th><th>Fair</th><th>Break-even*</th><th>Streak</th><th>Worst loss run</th><th>Open entry</th></tr>
                            </thead>
                            <tbody>
                                {selected.observers.map(o => (
                                    <tr key={o.id}>
                                        <td><b>{o.label}</b></td>
                                        <td>{o.trades}</td>
                                        <td>{o.wins}</td>
                                        <td>{o.losses}</td>
                                        <td>{pct(o.winRate)}</td>
                                        <td>{o.recentTrades >= 20 ? pct(o.recentRate, 0) : '–'}</td>
                                        <td>{pct(o.baseline, 0)}</td>
                                        <td>{pct(o.breakEven)}</td>
                                        <td>{o.streak > 0 ? `${o.streak} W` : o.streak < 0 ? `${-o.streak} L` : '–'}</td>
                                        <td>{o.longestLoss}</td>
                                        <td>{o.pending === null ? '–' : `digit ${o.pending}`}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <p className='b93-muted b93-small'>
                        A trade needs two ticks (entry, then exit); the last tick is only an open entry. *Break-even uses assumed payouts, not live quotes. {selected.counts.backfilled} ticks were read from Deriv history, {selected.counts.live} were seen live.
                    </p>
                </section>
            )}

            <section className='b93-bottom'>
                <div>
                    <h3 className='b93-h'>What happened lately</h3>
                    {snap.events.length === 0 ? <p className='b93-muted b93-small'>Nothing yet. Changes in the answer, regimes and warnings appear here.</p> : (
                        <ul className='b93-events'>
                            {events.map(e => (
                                <li key={e.id} className={`is-${e.severity}`}>
                                    <time>{stamp(e.t)}</time>
                                    <div><b>{e.title}</b><small>{e.detail}</small></div>
                                </li>
                            ))}
                        </ul>
                    )}
                    {snap.events.length > 8 && <button type='button' className='b93-link' onClick={() => setShowAllEvents(v => !v)}>{showAllEvents ? 'Show fewer' : `Show all ${snap.events.length}`}</button>}
                </div>
                <div className='b93-settings'>
                    <h3 className='b93-h'>Setting</h3>
                    <label>
                        Minimum Bot 93 score (%)
                        <span>
                            <input type='number' min='0' max='100' value={minInput} onChange={e => setMinInput(e.target.value)} onBlur={applyMin} onKeyDown={e => e.key === 'Enter' && applyMin()} />
                        </span>
                    </label>
                    <p className='b93-muted b93-small'>Keep this the same as MINIMUM SCORE PERCENT in Bot 93 (default 70).</p>
                    {snap.gaps.length > 0 && (
                        <>
                            <h4>Times nothing was watched</h4>
                            <ul className='b93-gaps'>{snap.gaps.slice(-4).reverse().map(g => <li key={g.from}>{stamp(g.from)} → {stamp(g.to)} ({span(g.to - g.from)})</li>)}</ul>
                        </>
                    )}
                </div>
            </section>

            <p className='b93-foot'>
                Every check counts trades, not ticks: an entry tick, then the exit tick that wins or loses, on each market's own ticks. This gate reads recent trades and says whether conditions look good or bad for Bot 93. It is not a prediction of the next digit and not a promise of profit: the digits are random and every contract pays less than its fair odds. It only watches while the app is open, and it never buys anything. Bot 93 itself must still be run by you.
            </p>
        </div>
    );
};

export default Bot93Gate;
