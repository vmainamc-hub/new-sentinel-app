import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { PremiumDerivApiService } from '@/services/premium-deriv-api.service';
import { analyzeMarket, CONTRACTS, createMarketState, digitFromQuote, discardPendingAsUnconfirmed, MARKETS, processLiveTick, type MarketIntelligence, type MarketState, seedHistoricalModels } from './quant-engine';
import './quant-intel.scss';

const STORAGE_KEY = 'apex.sixfold-intelligence.shadow.v1';
type RuntimeState = { markets: Record<string, MarketState>; statuses: Record<string, string>; errors: Record<string, string> };
const freshRuntime = (): RuntimeState => ({ markets: Object.fromEntries(MARKETS.map(m => [m.symbol, createMarketState(m.symbol)])), statuses: {}, errors: {} });
const decimalsFromActive = (item: any, fallback: number) => {
    const pip = Number(item?.pip_size ?? item?.pip);
    if (!Number.isFinite(pip) || pip <= 0) return fallback;
    if (pip < 1) return Math.max(0, Math.min(10, Math.round(-Math.log10(pip))));
    return Number.isInteger(pip) && pip <= 10 ? pip : fallback;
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
            outcomes: Array.isArray(source.outcomes) ? source.outcomes.slice(-2500).map(Boolean) : [],
            recent: Array.isArray(source.recent) ? source.recent.slice(-100) : [], unconfirmed: Number(source.unconfirmed) || 0 };
    }
    state.digits = Array.isArray(stored.digits) ? stored.digits.filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 9).slice(-2500) : [];
    state.acceptedTicks = Number(stored.acceptedTicks) || 0;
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
            hmm: state.hmm, garchVariance: state.garchVariance,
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
    const runtimeRef = useRef<RuntimeState>(freshRuntime());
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

    const intelligence = useMemo<MarketIntelligence[]>(() => MARKETS.map(market =>
        analyzeMarket(runtime.markets[market.symbol] ?? createMarketState(market.symbol), market.label)), [runtime]);
    const active = intelligence.find(m => m.symbol === selected) ?? intelligence[0];
    const activeState = runtime.markets[selected];
    const settled = intelligence.reduce((sum, market) => sum + market.contracts.reduce((n, c) => n + c.settled, 0), 0);
    const open = Object.values(runtime.markets).reduce((sum, market) => sum + Object.keys(market.pending).length, 0);
    const liveTicks = intelligence.reduce((sum, market) => sum + (runtime.markets[market.symbol]?.acceptedTicks ?? 0), 0);
    const candidates = intelligence.flatMap(market => market.contracts
        .filter(contract => contract.watchScore !== null && contract.pValue !== null)
        .map(contract => ({ market: market.label, symbol: market.symbol, ...contract, danger: market.danger })))
        .filter(row => row.danger < 60);
    const byPValue = candidates.slice().sort((a, b) => (a.pValue ?? 1) - (b.pValue ?? 1));
    const qValues = new Map<string, number>();
    let runningQ = 1;
    for (let i = byPValue.length - 1; i >= 0; i -= 1) {
        runningQ = Math.min(runningQ, (byPValue[i].pValue ?? 1) * byPValue.length / (i + 1));
        qValues.set(byPValue[i].symbol + '|' + byPValue[i].id, runningQ);
    }
    const leaders = candidates.filter(row => (qValues.get(row.symbol + '|' + row.id) ?? 1) <= 0.10)
        .sort((a, b) => (b.watchScore ?? 0) - (a.watchScore ?? 0)).slice(0, 5);

    return (
        <div className='quant-intel'>
            <header className='qi-header'>
                <div><div className='qi-kicker'>QUANTITATIVE MARKET RESEARCH</div><h1>SIXFOLD <span>INTELLIGENCE</span></h1><p>12 markets · 72 shadow contracts · one-tick settlement</p></div>
                <div className='qi-live'><i className={connected ? 'on' : ''} />{loading ? 'INITIALISING' : connected ? 'LIVE SHADOW' : 'OFFLINE'}</div>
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
                            <td><b>{m.label}</b><small>{m.symbol}</small></td>
                            <td><span className={`qi-risk ${dangerClass(m.dangerBand)}`}>{m.danger} · {m.dangerBand}</span></td>
                            <td><span className={`qi-regime ${m.regime.toLowerCase()}`}>{m.regime}</span></td>
                            <td>{m.volatility.toFixed(2)}</td><td>{m.kalmanMean.toFixed(2)}</td>
                            {m.contracts.map(c => <td key={c.id}><b>{c.winRate === null ? '—' : pct(c.winRate)}</b><small>{c.settled} n</small></td>)}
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
                        <Metric label='MAX DRAWDOWN' value={Math.max(0, ...active.contracts.map(c => c.drawdown)) + 'u'} />
                        <Metric label='FEED GAPS' value={activeState.gaps} />
                        <Metric label='UNCONFIRMED' value={active.contracts.reduce((sum, c) => sum + (activeState.ledgers[c.id].unconfirmed || 0), 0)} />
                        <Metric label='DUPLICATES' value={activeState.duplicateTicks} />
                        <Metric label='INNOVATION' value={active.kalmanInnovation.toFixed(2)} />
                    </div>
                    <small className='qi-footnote'>Risk score is a monitoring composite, not a probability of the next tick.</small>
                </div>
            </section>}
            <section className='qi-section'>
                <div className='qi-section-head'><div><span>04 / SIX-TRADER LEDGER</span><h2>{active?.label ?? 'Selected market'} · contract performance</h2></div><small>One tick per trade · paper results only</small></div>
                <div className='qi-trader-grid'>{active?.contracts.map(c => (
                    <article className='qi-trader' key={c.id}>
                        <div className='qi-trader-top'><b>{c.label}</b><span>{c.id}</span></div>
                        <strong className={c.edgePp !== null && c.edgePp >= 0 ? 'positive' : 'negative'}>{pct(c.winRate)}</strong>
                        <div className='qi-baseline'>Uniform baseline {pct(c.baseline)} · {signed(c.edgePp)}</div>
                        <div className='qi-mini-stats'><span>W <b>{c.wins}</b></span><span>L <b>{c.losses}</b></span><span>n <b>{c.settled}</b></span></div>
                        <div className='qi-trader-foot'><span>Loss streak <b>{c.lossStreak}</b></span><span>Max DD <b>{c.drawdown}u</b></span></div>
                        <div className='qi-trader-foot'><span>Loss velocity <b>{signed(c.lossVelocity, '')}</b></span><span>Acceleration <b>{signed(c.lossAcceleration, '')}</b></span></div>
                        {c.watchScore !== null && active.danger < 60 ? <em className='qi-watch'>PRELIMINARY SIGNAL · {c.watchScore.toFixed(0)}</em> : <em className='qi-neutral'>NO CONFIRMED EDGE</em>}
                    </article>
                ))}</div>
                <p className='qi-footnote'>Win-rate deviation is compared with the uniform-digit baseline. Without live Deriv proposal prices, payout-adjusted EV and profitability are intentionally unavailable.</p>
            </section>
            <section className='qi-section'>
                <div className='qi-section-head'><div><span>05 / RESEARCH QUEUE</span><h2>Statistical watchlist</h2></div><small>BH-adjusted q ≤ 10% · 95% Wilson lower bound · n ≥ 100</small></div>
                {leaders.length ? <div className='qi-watchlist'>{leaders.map(row => (
                    <button type='button' key={row.symbol + row.id} onClick={() => setSelected(row.symbol)}>
                        <b>{row.market}</b><span>{row.label}</span><strong>{signed(row.edgePp)}</strong><em>WATCH {row.watchScore?.toFixed(0)}</em>
                    </button>
                ))}</div> : <div className='qi-empty'>No statistically qualified watch candidates yet. The engine will not manufacture an edge.</div>}
            </section>
            <footer className='qi-footer'><span>MODEL STACK · KALMAN · 3-STATE HMM · GARCH(1,1) · BETA-BINOMIAL CHANGE DETECTION</span><span>{lastSave ? 'LEDGER SAVED LOCALLY' : 'LOCAL SHADOW LEDGER'}</span></footer>
        </div>
    );
};
export default QuantIntelPage;
