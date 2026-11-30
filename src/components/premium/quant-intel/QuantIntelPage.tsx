import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { PremiumDerivApiService } from '@/services/premium-deriv-api.service';
import { useApiBase } from '@/hooks/useApiBase';
import { analyzeMarket, ANALYSIS_WINDOWS, CONTRACTS, createMarketState, digitFromQuote, discardPendingAsUnconfirmed, historicalReplay, MARKETS, payoutEconomics, processLiveTick, seriesOf, type MarketIntelligence, type MarketState, seedHistoricalModels } from './quant-engine';
import { CUSUM_DESIGN, readMarketDeterioration } from './deterioration';
import { assessIntegrity, DATA_SOURCE } from './integrity';
import { jointLossProfile, jointPosterior, marketGate, UNIFORM_CORRELATION } from './joint';
import { benjaminiHochberg, digitUniformityTest, effectiveSampleSize, winRateAbove } from './statistics';
import ReplayLabPanel from './ReplayLabPanel';
import './quant-intel.scss';

const STORAGE_KEY = 'apex.sixfold-intelligence.shadow.v1';
const quoteKey = (symbol: string, id: string) => `${symbol}|${id}`;
type RuntimeState = { markets: Record<string, MarketState>; statuses: Record<string, string>; errors: Record<string, string> };
type ProposalQuote = { askPrice: number; payout: number; currency: string; quotedAt: number };
const freshRuntime = (): RuntimeState => ({ markets: Object.fromEntries(MARKETS.map(m => [m.symbol, createMarketState(m.symbol)])), statuses: {}, errors: {} });
const decimalsFromActive = (item: any, fallback: number) => {
    const pip = String(item?.pip_size ?? item?.pip ?? '');
    if (!pip) return fallback;
    if (!pip.includes('.')) return pip === '1' ? 0 : fallback;
    return pip.split('.')[1].replace(/0+$/, '').length || fallback;
};
const readPersisted = (): Record<string, any> => {
    try { const raw = window.localStorage.getItem(STORAGE_KEY); return raw ? JSON.parse(raw) : {}; } catch { return {}; }
};
const restoreMarket = (symbol: string, stored: any, historyDigits: number[]) => {
    const state = createMarketState(symbol, historyDigits);
    seedHistoricalModels(state);
    if (!stored || typeof stored !== 'object') return state;
    for (const spec of CONTRACTS) {
        const source = stored.ledgers?.[spec.id];
        if (!source) continue;
        state.ledgers[spec.id] = { ...state.ledgers[spec.id], ...source,
            outcomes: Array.isArray(source.outcomes) ? source.outcomes.slice(-5000).map(Boolean) : [],
            recent: Array.isArray(source.recent) ? source.recent.slice(-100) : [], unconfirmed: Number(source.unconfirmed) || 0 };
    }
    // Earlier sessions' digits are older than the history just fetched, so they are not put back: the series stays in order.
    state.digits = [];
    state.acceptedTicks = Number(stored.acceptedTicks) || 0;
    state.restoredTicks = state.acceptedTicks;
    state.segments = (Number(stored.segments) || 1) + 1;
    state.duplicateTicks = Number(stored.duplicateTicks) || 0;
    state.gaps = Number(stored.gaps) || 0;
    state.kalman = stored.kalman ?? state.kalman;
    state.hmm = Array.isArray(stored.hmm) && stored.hmm.length === 3 ? stored.hmm : state.hmm;
    state.garchVariance = Number(stored.garchVariance) || state.garchVariance;
    state.pending = stored.pending && typeof stored.pending === 'object' ? stored.pending : {};
    discardPendingAsUnconfirmed(state);
    state.lastEpoch = 0;
    return state;
};
const saveRuntime = (runtime: RuntimeState) => {
    try {
        const payload: Record<string, any> = {};
        for (const [symbol, state] of Object.entries(runtime.markets)) payload[symbol] = {
            ledgers: Object.fromEntries(CONTRACTS.map(spec => [spec.id, { ...state.ledgers[spec.id], recent: state.ledgers[spec.id].recent.slice(-100) }])), pending: state.pending, digits: state.digits, acceptedTicks: state.acceptedTicks,
            duplicateTicks: state.duplicateTicks, gaps: state.gaps, kalman: state.kalman,
            hmm: state.hmm, garchVariance: state.garchVariance, segments: state.segments,
        };
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch { /* Storage failure never stops the live research feed. */ }
};
const pct = (value: number | null) => value === null ? '—' : `${(value * 100).toFixed(1)}%`;
const signed = (value: number | null, suffix = 'pp') => value === null ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(1)}${suffix}`;
const dangerClass = (band: string) => band.toLowerCase();
const Metric = ({ label, value, note }: { label: string; value: ReactNode; note?: string }) => (
    <div className='qi-metric'><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>
);

const QuantIntelPage = () => {
    const { authData } = useApiBase();
    const currency = authData?.currency || 'USD';
    const [quotes, setQuotes] = useState<Record<string, ProposalQuote>>({});
    const runtimeRef = useRef<RuntimeState>(freshRuntime());
    const lastReceivedRef = useRef<Record<string, number>>({});
    const decimalsRef = useRef<Record<string, number>>(Object.fromEntries(MARKETS.map(m => [m.symbol, m.decimals])));
    const [runtime, setRuntime] = useState<RuntimeState>(runtimeRef.current);
    const [selected, setSelected] = useState('R_100');
    const [connected, setConnected] = useState(false);
    const [loading, setLoading] = useState(true);
    const [lastSave, setLastSave] = useState(0);
    const publish = () => setRuntime({ ...runtimeRef.current, markets: { ...runtimeRef.current.markets } });

    useEffect(() => {
        let alive = true;
        const disposers: Array<() => void> = [];
        const persisted = readPersisted();
        runtimeRef.current = freshRuntime(); setRuntime(runtimeRef.current); setLoading(true);
        const start = async () => {
            let active: any[] = [];
            try { active = await PremiumDerivApiService.activeSymbols(); } catch { /* use known precision */ }
            active.forEach(item => {
                const symbol = item?.underlying_symbol || item?.symbol;
                const market = MARKETS.find(m => m.symbol === symbol);
                if (market) decimalsRef.current[symbol] = decimalsFromActive(item, market.decimals);
            });
            const queue = [...MARKETS];
            const worker = async () => {
                for (let market = queue.shift(); market && alive; market = queue.shift()) {
                    let warmed = false;
                    try {
                        const dispose = await PremiumDerivApiService.subscribeTicks(market.symbol, tick => {
                            if (!alive || !warmed) return;
                            lastReceivedRef.current[market.symbol] = Date.now();
                            const result = processLiveTick(runtimeRef.current.markets[market.symbol], tick, decimalsRef.current[market.symbol]);
                            if (result.accepted) publish();
                        });
                        if (alive) disposers.push(dispose); else dispose();
                        let prices: number[] = [];
                        let historyError = '';
                        try { prices = await PremiumDerivApiService.ticksHistory(market.symbol, 1000); }
                        catch (error) { historyError = error instanceof Error ? error.message : String(error); }
                        if (!alive) return;
                        const digits = prices.map(price => {
                            try { return digitFromQuote(price, decimalsRef.current[market.symbol]); } catch { return -1; }
                        }).filter((d: number) => d >= 0);
                        runtimeRef.current.markets[market.symbol] = restoreMarket(market.symbol, persisted[market.symbol], digits);
                        runtimeRef.current.statuses[market.symbol] = historyError ? 'LIVE · NO HISTORY' : 'LIVE · SHADOW';
                        runtimeRef.current.errors[market.symbol] = historyError;
                        warmed = true; publish();
                    } catch (error) {
                        if (!alive) return;
                        runtimeRef.current.statuses[market.symbol] = 'FEED ERROR';
                        runtimeRef.current.errors[market.symbol] = error instanceof Error ? error.message : String(error);
                        publish();
                    }
                }
            };
            await Promise.all([worker(), worker(), worker()]);
            if (alive) { setConnected(Object.values(runtimeRef.current.statuses).some(status => status.startsWith('LIVE'))); setLoading(false); }
        };
        void start();
        const saveTimer = window.setInterval(() => { if (alive) { saveRuntime(runtimeRef.current); setLastSave(Date.now()); } }, 5000);
        return () => {
            alive = false; window.clearInterval(saveTimer);
            disposers.forEach(dispose => { try { dispose(); } catch { /* already released */ } });
            saveRuntime(runtimeRef.current);
        };
    }, []);

    useEffect(() => {
        let alive = true;
        let quoting = false;
        const refreshQuotes = async () => {
            if (quoting) return;
            quoting = true;
            const queue = MARKETS.flatMap(market => CONTRACTS.map(contract => ({ market, contract })));
            const next: Record<string, ProposalQuote> = {};
            const worker = async () => {
                for (let item = queue.shift(); item && alive; item = queue.shift()) {
                    const { market, contract } = item;
                    const parameters = {
                        amount: 1, basis: 'stake' as const,
                        contract_type: contract.side === 'UNDER' ? 'DIGITUNDER' : 'DIGITOVER',
                        currency, underlying_symbol: market.symbol,
                        duration: 1, duration_unit: 't' as const, barrier: String(contract.barrier),
                    };
                    try {
                        let proposal: any;
                        try { proposal = await PremiumDerivApiService.proposal(parameters); }
                        catch { proposal = await PremiumDerivApiService.proposal({ ...parameters, amount: 10 }); }
                        const askPrice = Number(proposal.ask_price), payout = Number(proposal.payout);
                        if (Number.isFinite(askPrice) && askPrice > 0 && Number.isFinite(payout) && payout > 0) {
                            next[quoteKey(market.symbol, contract.id)] = { askPrice, payout, currency, quotedAt: Date.now() };
                        }
                    } catch { /* unavailable proposal means no EV is displayed for this contract */ }
                }
            };
            try {
                await Promise.all([worker(), worker()]);
                if (alive) setQuotes(next);
            } finally { quoting = false; }
        };
        void refreshQuotes();
        const timer = window.setInterval(() => { void refreshQuotes(); }, 5 * 60 * 1000);
        return () => { alive = false; window.clearInterval(timer); };
    }, [currency]);

    const intelligence = useMemo<MarketIntelligence[]>(() => MARKETS.map(market =>
        analyzeMarket(runtime.markets[market.symbol] ?? createMarketState(market.symbol), market.label)), [runtime]);
    const active = intelligence.find(m => m.symbol === selected) ?? intelligence[0];
    const activeState = runtime.markets[selected];
    const settled = intelligence.reduce((sum, market) => sum + market.contracts.reduce((n, c) => n + c.settled, 0), 0);
    const open = Object.values(runtime.markets).reduce((sum, market) => sum + Object.keys(market.pending).length, 0);
    const liveTicks = intelligence.reduce((sum, market) => sum + (runtime.markets[market.symbol]?.acceptedTicks ?? 0), 0);
    const candidates = intelligence.flatMap(market => market.contracts
        .filter(contract => contract.effectiveN >= 100 && contract.pValue !== null)
        .map(contract => ({ market: market.label, symbol: market.symbol, ...contract, danger: market.danger })));
    // A contract is only a candidate when its win rate beats the PAYOUT BREAK-EVEN (ask / payout), not fair odds, after
    // multiple-testing control across every mature contract, and only inside a market whose digits are not uniform.
    const gate = marketGate(intelligence.map(m => ({ symbol: m.symbol, uniformityP: (runtime.markets[m.symbol] ? digitUniformityTest(seriesOf(runtime.markets[m.symbol]).slice(-2500)) : null)?.p ?? null })));
    const tested = candidates.map(row => {
        const quote = quotes[quoteKey(row.symbol, row.id)];
        const wins = Math.round((row.rollingWinRate ?? 0) * Math.min(row.settled, 5000));
        const n = Math.min(row.settled, 5000);
        const p = quote ? winRateAbove(wins, n, quote.askPrice / quote.payout, row.effectiveN).p : 1;
        return { row, quote, p };
    });
    const qs = benjaminiHochberg(tested.map(t => t.p));
    const leaders = tested.map((t, i) => ({ ...t.row, quote: t.quote, q: qs[i], economics: t.quote ? payoutEconomics(t.row.rollingWinRate ?? t.row.winRate ?? 0, t.quote.askPrice, t.quote.payout) : null }))
        .filter(row => row.quote && row.danger < 60 && row.q <= 0.10 && gate[row.symbol]?.open && (row.economics?.expectedValue ?? 0) > 0)
        .sort((a, b) => (b.economics?.expectedValue ?? 0) - (a.economics?.expectedValue ?? 0)).slice(0, 5);
    const activeSeries = activeState ? seriesOf(activeState) : [];
    const integrity = activeState ? assessIntegrity(activeState, { now: Date.now(), lastReceivedAt: lastReceivedRef.current[selected] ?? null }) : null;
    const deterioration = activeState ? readMarketDeterioration(activeState, activeSeries) : null;
    const jointLoss = activeSeries.length >= 200 ? jointLossProfile(activeSeries.slice(-1000)) : null;
    const breakEvens = Object.fromEntries(CONTRACTS.map(c => { const q = quotes[quoteKey(selected, c.id)]; return [c.id, q ? q.askPrice / q.payout : c.baseline / 0.95]; })) as Record<(typeof CONTRACTS)[number]['id'], number>;
    const posterior = activeSeries.length >= 200 ? jointPosterior(activeSeries.slice(-2500), breakEvens) : null;
    const quotedCount = CONTRACTS.filter(c => quotes[quoteKey(selected, c.id)]).length;
    void effectiveSampleSize;
    const modelReadout = active ? [
        active.changeProbability >= 0.65 ? 'Change-point pressure elevated' : '',
        active.regime === 'TURBULENT' && active.regimeProbability >= 0.55 ? 'Turbulent regime dominant' : '',
        active.fluctuationRatio !== null && active.fluctuationRatio >= 1.5 ? 'Short-horizon fluctuation expanding' : '',
        active.contracts.some(c => (c.lossAcceleration ?? 0) >= 0.15) ? 'Loss acceleration detected' : '',
        (active.multiLossRate ?? 0) >= 0.5 ? 'Multi-contract losses clustering' : '',
    ].filter(Boolean).slice(0, 2).join(' · ') || 'No high-severity statistical anomaly in the current window.' : '';

    return (
        <div className='quant-intel'>
            <header className='qi-header'>
                <div><div className='qi-kicker'>QUANTITATIVE MARKET RESEARCH</div><h1>SIXFOLD <span>INTELLIGENCE</span></h1><p>12 markets · 72 shadow contracts · one-tick settlement</p></div>
                <div className='qi-live'><i className={connected ? 'on' : ''} />{loading ? 'INITIALISING' : connected ? 'LIVE SHADOW' : 'OFFLINE'}<small>{Object.keys(quotes).length}/72 payout quotes · {currency}</small></div>
            </header>
            <section className='qi-overview'>
                <Metric label='MARKETS' value='12' note='Volatility indices' />
                <Metric label='VIRTUAL TRADERS' value='72' note='6 per market' />
                <Metric label='SETTLED SHADOWS' value={settled.toLocaleString()} note='Live only' />
                <Metric label='LIVE TICKS' value={liveTicks.toLocaleString()} note='Accepted, deduplicated' />
                <Metric label='OPEN SIMULATIONS' value={open.toLocaleString()} note='After first tick' />
            </section>
            <section className='qi-section'>
                <div className='qi-section-head'><div><span>01 / CROSS-MARKET</span><h2>Market matrix</h2></div><small>Tap a market to inspect its models</small></div>
                <div className='qi-table-wrap'><table className='qi-table'>
                    <thead><tr><th>MARKET</th><th>DANGER</th><th>REGIME</th><th>VOL</th><th>KALMAN μ</th>{CONTRACTS.map(c => <th key={c.id}>{c.id}</th>)}</tr></thead>
                    <tbody>{intelligence.map(m => (
                        <tr key={m.symbol} className={selected === m.symbol ? 'selected' : ''} onClick={() => setSelected(m.symbol)}>
                            <td><b>{m.label}</b><small>{m.symbol} · {runtime.statuses[m.symbol] ?? 'CONNECTING'}</small></td>
                            <td><span className={`qi-risk ${dangerClass(m.dangerBand)}`}>{m.danger} · {m.dangerBand}</span></td>
                            <td><span className={`qi-regime ${m.regime.toLowerCase()}`}>{m.regime}</span></td>
                            <td>{m.volatility.toFixed(2)}</td><td>{m.kalmanMean.toFixed(2)}</td>
                            {m.contracts.map(c => <td key={c.id}><b>{c.winRate === null ? '—' : pct(c.winRate)}</b><small>{c.settled} n · n_eff {c.effectiveN.toFixed(0)}</small></td>)}
                        </tr>
                    ))}</tbody>
                </table></div>
            </section>
            {active && activeState && <section className='qi-detail-grid'>
                <div className='qi-panel'>
                    <div className='qi-section-head'><div><span>02 / STATE ESTIMATION</span><h2>{active.label}</h2></div><small>{active.symbol}</small></div>
                    <div className='qi-model-grid'>
                        <Metric label='KALMAN STATE μ' value={active.kalmanMean.toFixed(3)} note={`± ${active.kalmanUncertainty.toFixed(3)} uncertainty`} />
                        <Metric label='HMM REGIME' value={active.regime} note={`${(active.regimeProbability * 100).toFixed(1)}% posterior`} />
                        <Metric label='GARCH σ' value={active.volatility.toFixed(3)} note='Conditional volatility' />
                        <Metric label='FLUCTUATION' value={active.fluctuationRatio === null ? '—' : active.fluctuationRatio.toFixed(2) + '×'} note='Short / long realised volatility' />
                        <Metric label='BAYES CHANGE' value={`${(active.changeProbability * 100).toFixed(1)}%`} note='Recent vs baseline shock rate' />
                        <Metric label='DIGIT ENTROPY' value={active.entropy.toFixed(3)} note='Maximum ≈ 3.322 bits' />
                        <Metric label='LAST DIGIT' value={active.lastDigit ?? '—'} note={`${active.ticks} live observations`} />
                    </div>
                    <div className='qi-regime-bar'>{active.regimeProbabilities.map((value, index) => <div key={index} className={['quiet','normal','turbulent'][index]} style={{ width: `${value * 100}%` }} />)}</div>
                    <div className='qi-regime-legend'><span>QUIET {pct(active.regimeProbabilities[0])}</span><span>NORMAL {pct(active.regimeProbabilities[1])}</span><span>TURBULENT {pct(active.regimeProbabilities[2])}</span></div>
                </div>
                <div className='qi-panel qi-danger-panel'>
                    <div className='qi-section-head'><div><span>03 / RISK ENGINE</span><h2>Danger monitor</h2></div><b className={`qi-risk ${dangerClass(active.dangerBand)}`}>{active.danger} / 100</b></div>
                    <div className='qi-danger-track'><i style={{ width: `${active.danger}%` }} /></div>
                    <div className='qi-risk-breakdown'>
                        <Metric label='CHANGE-POINT' value={pct(active.changeProbability)} />
                        <Metric label='MULTI-LOSS RATE' value={pct(active.multiLossRate)} />
                        <Metric label='CROSS-TRADER |ρ|' value={pct(active.meanCrossContractCorrelation)} />
                        <Metric label='MAX DRAWDOWN' value={Math.max(0, ...active.contracts.map(c => c.drawdown)) + 'u'} />
                        <Metric label='FEED GAPS' value={activeState.gaps} />
                        <Metric label='UNCONFIRMED' value={active.contracts.reduce((sum, c) => sum + (activeState.ledgers[c.id].unconfirmed || 0), 0)} />
                        <Metric label='DUPLICATES' value={activeState.duplicateTicks} />
                        <Metric label='INNOVATION' value={active.kalmanInnovation.toFixed(2)} />
                    </div>
                    <small className='qi-footnote'>Risk score is a monitoring composite, not a probability of the next tick.</small>
                </div>
            </section>}
            <section className='qi-readout'><span>MODEL READOUT</span><p>{modelReadout}</p></section>
            <section className='qi-section'>
                <div className='qi-section-head'><div><span>04 / SIX-TRADER LEDGER</span><h2>{active?.label ?? 'Selected market'} · contract performance</h2></div><small>One tick per trade · paper results only</small></div>
                <div className='qi-trader-grid'>{active?.contracts.map(c => (
                    <article className='qi-trader' key={c.id}>
                        <div className='qi-trader-top'><b>{c.label}</b><span>{c.id}</span></div>
                        <strong className={c.edgePp !== null && c.edgePp >= 0 ? 'positive' : 'negative'}>{pct(c.winRate)}</strong>
                        <div className='qi-baseline'>Uniform baseline {pct(c.baseline)} · {signed(c.edgePp)}</div>
                        <div className='qi-mini-stats'><span>W <b>{c.wins}</b></span><span>L <b>{c.losses}</b></span><span>n <b>{c.settled}</b></span></div>
                        <div className='qi-trader-foot'><span>Loss streak <b>{c.lossStreak}</b></span><span>Current DD <b>{c.currentDrawdown}u</b></span></div>
                        <div className='qi-trader-foot'><span>Loss velocity <b>{signed(c.lossVelocity, '')}</b></span><span>DD velocity <b>{signed(c.drawdownVelocity, 'u')}</b></span></div>
                        {(() => { const quote = quotes[quoteKey(active.symbol, c.id)]; const ev = quote && c.winRate !== null && c.settled >= 100 && c.effectiveN >= 100 ? payoutEconomics(c.rollingWinRate ?? c.winRate, quote.askPrice, quote.payout) : null; return <div className='qi-trader-foot'><span>EV / {quote ? quote.askPrice.toFixed(2) : '—'} {currency} <b>{ev ? (ev.expectedValue >= 0 ? '+' : '') + ev.expectedValue.toFixed(3) : '—'}</b></span><span>BE <b>{ev ? pct(ev.breakEvenRate) : '—'}</b></span></div>; })()}
                        {c.watchScore !== null && active.danger < 60 ? <em className='qi-watch'>PRELIMINARY SIGNAL · {c.watchScore.toFixed(0)}</em> : <em className='qi-neutral'>NO CONFIRMED EDGE</em>}
                    </article>
                ))}</div>
                <p className='qi-footnote'>Displayed win rate is cumulative; EV uses the rolling 5,000-outcome win rate and current Deriv ask-price/payout quote. EV is a shadow estimate, not realised profit.</p>
                <div className='qi-table-wrap'><table className='qi-table'><thead><tr><th>ROLLING LOSS RATE</th>{ANALYSIS_WINDOWS.map(size => <th key={size}>{size.toLocaleString()}</th>)}</tr></thead>
                    <tbody>{active?.contracts.map(contract => <tr key={contract.id}><td><b>{contract.label}</b></td>{ANALYSIS_WINDOWS.map(size => <td key={size}>{pct(contract.windowRates[size])}</td>)}</tr>)}</tbody></table></div>
            </section>
            <section className='qi-section'>
                <div className='qi-section-head'><div><span>05 / HISTORICAL REPLAY</span><h2>Historical next-tick baseline</h2></div><small>Warm-up only · never merged into live shadow results</small></div>
                {activeState && <div className='qi-table-wrap'><table className='qi-table'><thead><tr><th>CONTRACT</th><th>HISTORICAL WINS</th><th>LOSSES</th><th>WIN RATE</th><th>UNIFORM BASELINE</th><th>EDGE</th></tr></thead>
                    <tbody>{historicalReplay(activeState.historyDigits).map(row => { const spec = CONTRACTS.find(c => c.id === row.id)!; return <tr key={row.id}><td><b>{spec.label}</b></td><td>{row.wins}</td><td>{row.losses}</td><td>{pct(row.rate)}</td><td>{pct(spec.baseline)}</td><td>{signed(row.rate === null ? null : (row.rate - spec.baseline) * 100)}</td></tr>; })}</tbody></table></div>}
            </section>
            <section className='qi-section'>
                <div className='qi-section-head'><div><span>06 / RESEARCH QUEUE</span><h2>Statistical watchlist</h2></div><small>Beats payout break-even · BH q ≤ 10% · non-uniform market gate · n_eff ≥ 100</small></div>
                {leaders.length ? <div className='qi-watchlist'>{leaders.map(row => (
                    <button type='button' key={row.symbol + row.id} onClick={() => setSelected(row.symbol)}>
                        <b>{row.market}</b><span>{row.label}</span><strong>{row.economics ? (row.economics.expectedValue >= 0 ? '+' : '') + row.economics.expectedValue.toFixed(3) + ' ' + row.quote?.currency : '—'}</strong><em>EV / {row.quote?.askPrice.toFixed(2)} · q≤10%</em>
                    </button>
                ))}</div> : <div className='qi-empty'>{Object.keys(quotes).length === 0 ? 'Payout quotes are unavailable; no EV ranking is shown yet.' : 'No candidate currently clears the statistical, danger and positive payout-adjusted EV filters.'}</div>}
            </section>
            {integrity && <section className='qi-section'>
                <div className='qi-section-head'><div><span>00 / DATA INTEGRITY</span><h2>Feed audit · {active?.label}</h2></div><b className={`qi-risk ${integrity.level === 'VERIFIED' ? 'low' : integrity.level === 'DEGRADED' ? 'elevated' : integrity.level === 'WARMING' ? 'moderate' : 'critical'}`}>{integrity.level}</b></div>
                <div className='qi-model-grid'>
                    <Metric label='SOURCE' value='Deriv' note={DATA_SOURCE} />
                    <Metric label='LIVE THIS SESSION' value={integrity.liveTicks.toLocaleString()} note={`${integrity.restoredTicks.toLocaleString()} earlier-session ledger ticks`} />
                    <Metric label='HISTORY TICKS' value={integrity.historyTicks.toLocaleString()} note='Deriv ticks_history, warm-up only' />
                    <Metric label='PRECISION' value={activeState?.decimalsUsed ?? '—'} note={activeState && activeState.fallbackDigitTicks ? `${activeState.fallbackDigitTicks} ticks on fallback table` : 'Deriv pip_size'} />
                    <Metric label='GAP / DUPLICATE' value={`${(integrity.gapRate * 100).toFixed(1)}% / ${(integrity.duplicateRate * 100).toFixed(0)}%`} />
                    <Metric label='DIGIT UNIFORMITY p' value={integrity.uniformityP === null ? '—' : integrity.uniformityP.toExponential(1)} note='Fair digits are uniform' />
                </div>
                <small className='qi-footnote'>{integrity.issues.length ? integrity.issues.map(i => i.text).join(' ') : 'No integrity issue found.'} Nothing on this page is generated or simulated: every digit is read from a tick Deriv sent. {integrity.trusted ? '' : 'Statistics below are NOT trustworthy until this clears.'}</small>
            </section>}
            {deterioration && <section className='qi-section'>
                <div className='qi-section-head'><div><span>07 / EARLY DETERIORATION</span><h2>Loss-pattern change · {active?.label}</h2></div><b className={`qi-risk ${deterioration.level === 'STABLE' ? 'low' : deterioration.level === 'WATCH' ? 'moderate' : deterioration.level === 'WARNING' ? 'high' : 'critical'}`}>{deterioration.level}</b></div>
                <div className='qi-table-wrap'><table className='qi-table'><thead><tr><th>CONTRACT</th><th>LEVEL</th><th>CUSUM / {CUSUM_DESIGN.h}</th><th>EWMA z</th><th>STREAK</th><th>CLUSTER p</th><th>LAST 50 LOSS</th></tr></thead>
                    <tbody>{deterioration.contracts.map(c => <tr key={c.id}><td><b>{c.id}</b></td><td>{c.level}</td><td>{c.cusum.toFixed(1)}</td><td>{c.ewmaZ === null ? '—' : c.ewmaZ.toFixed(1)}</td><td>{c.streak}</td><td>{c.clusterP === null ? '—' : c.clusterP.toFixed(3)}</td><td>{pct(c.recentLossRate)} <small>fair {pct(c.expectedLossRate)}</small></td></tr>)}</tbody></table></div>
                <small className='qi-footnote'>Digit mix {deterioration.pattern.p === null ? 'needs more ticks' : deterioration.pattern.shifted ? `CHANGED (p ${deterioration.pattern.p.toExponential(1)}), digit ${deterioration.pattern.risingDigit?.digit} rising ${signed(deterioration.pattern.risingDigit?.deltaPp ?? null)}` : 'stable'}. The CUSUM adds up small persistent loss excesses; on fair digits it false-alarms about once per {CUSUM_DESIGN.falseAlarmTicks} ticks per contract. It reports a changed loss pattern, not the next digit.</small>
            </section>}
            {jointLoss && <section className='qi-section'>
                <div className='qi-section-head'><div><span>08 / SIX CONTRACTS, ONE DIGIT</span><h2>Joint analysis · {active?.label}</h2></div><small>{quotedCount}/6 real payout quotes{quotedCount < 6 ? ' · missing ones assume a 5% margin' : ''}</small></div>
                <div className='qi-model-grid'>
                    <Metric label='MULTI-LOSS (3+ OF 6)' value={pct(jointLoss.multiLossShare)} note={`fair digits give ${pct(jointLoss.multiLossExpected)} · z ${jointLoss.multiLossZ === null ? '—' : jointLoss.multiLossZ.toFixed(1)}`} />
                    <Metric label='LOSS-COUNT SHAPE p' value={jointLoss.p === null ? '—' : jointLoss.p.toFixed(3)} note='vs fair-digit distribution' />
                    <Metric label='P(ANY REAL EDGE)' value={posterior ? pct(posterior.pAnyEdge) : '—'} note='Posterior, beats payout break-even' />
                    <Metric label='NESTED U6-U7 |ρ|' value={UNIFORM_CORRELATION[0][1].toFixed(2)} note='Structural, even on fair digits' />
                </div>
                {posterior && <div className='qi-table-wrap'><table className='qi-table'><thead><tr><th>CONTRACT</th><th>WIN PROB (90%)</th><th>BREAK-EVEN</th><th>P(ABOVE BREAK-EVEN)</th><th>P(BEST OF SIX)</th></tr></thead>
                    <tbody>{posterior.contracts.map(c => <tr key={c.id}><td><b>{c.label}</b></td><td>{pct(c.low)} – {pct(c.high)}</td><td>{pct(c.breakEven)}</td><td>{pct(c.pAboveBreakEven)}</td><td>{pct(c.pBest)}</td></tr>)}</tbody></table></div>}
                <small className='qi-footnote'>The six contracts are nested functions of one digit, so they are judged from one joint posterior over the ten digits, not as six independent win rates. {posterior && posterior.driverDigits.length ? `Digits carrying the evidence: ${posterior.driverDigits.map(d => `${d.digit} (z ${d.z.toFixed(1)})`).join(', ')}.` : 'No single digit departs from fair at |z| ≥ 2.'} Watchlist candidates must beat the payout break-even at BH q ≤ 10%, inside a market whose digits are non-uniform at BH q ≤ 10%.</small>
            </section>}
            <ReplayLabPanel selected={selected} label={active?.label ?? selected} quotes={quotes} decimals={decimalsRef.current} />
            <footer className='qi-footer'><span>VIRTUAL ONLY · NO ORDERS · MODEL STACK · KALMAN · 3-STATE HMM · GARCH(1,1) · BETA-BINOMIAL CHANGE DETECTION · CUSUM · EWMA</span><span>{lastSave ? 'LEDGER SAVED LOCALLY' : 'LOCAL SHADOW LEDGER'}</span></footer>
        </div>
    );
};
export default QuantIntelPage;
