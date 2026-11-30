import { useEffect, useRef, useState } from 'react';
import { PremiumDerivApiService } from '@/services/premium-deriv-api.service';
import { CONTRACTS, type ContractId, digitFromQuote, MARKETS } from './quant-engine';
import {
    type BandRow, type ContractOutOfSample, LAB_DEFAULTS, type LabMarket, type LabReport, type LabVerdict, labMinimumDigits, runReplayLab,
} from './replay-lab';

type Quote = { askPrice: number; payout: number };
type Props = {
    selected: string;
    label: string;
    quotes: Record<string, Quote>;
    decimals: Record<string, number>;
};

const HISTORY_TICKS = 5000;
const quoteKey = (symbol: string, id: string) => `${symbol}|${id}`;
const pct = (v: number | null, d = 1) => (v === null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v: number | null, d = 2) => (v === null ? '—' : v.toFixed(d));
const pval = (v: number | null) => (v === null ? '—' : v < 0.001 ? '<0.001' : v.toFixed(3));
const nextPaint = () => new Promise<void>(resolve => { window.setTimeout(resolve, 0); });
const verdictClass = (v: LabVerdict) => (v === 'EVIDENCE' ? 'evidence' : v === 'NO EVIDENCE' ? 'none' : 'unclear');

const BandTable = ({ rows, firstLabel }: { rows: BandRow[]; firstLabel: string }) => (
    <div className='qi-table-wrap'>
        <table className='qi-table'>
            <thead><tr><th>{firstLabel}</th><th>POINTS</th><th>MEAN NEXT Z</th><th>BAD NEXT WINDOW</th><th>90–95% RANGE</th><th>SHUFFLED: MEAN Z</th><th>SHUFFLED: BAD</th></tr></thead>
            <tbody>{rows.map(r => (
                <tr key={r.label}>
                    <td><b>{r.label}</b></td><td>{r.n}</td><td>{num(r.meanZ)}</td><td>{pct(r.badShare)}</td>
                    <td>{r.badLow === null || r.badHigh === null ? '—' : `${pct(r.badLow, 0)} – ${pct(r.badHigh, 0)}`}</td>
                    <td>{num(r.nullMeanZ)}</td><td>{pct(r.nullBadShare)}</td>
                </tr>
            ))}</tbody>
        </table>
    </div>
);

const ContractTable = ({ rows }: { rows: ContractOutOfSample[] }) => (
    <div className='qi-table-wrap'>
        <table className='qi-table'>
            <thead><tr><th>CONTRACT</th><th>PICKS</th><th>TRADES</th><th>WIN RATE</th><th>BREAK-EVEN</th><th>PROFIT / 1 STAKED</th></tr></thead>
            <tbody>{rows.map(r => (
                <tr key={r.contract}>
                    <td><b>{r.contract}</b></td><td>{r.picks}</td><td>{r.trades.toLocaleString()}</td><td>{pct(r.winRate)}</td><td>{pct(r.breakEven)}</td><td>{num(r.evPerStake, 3)}</td>
                </tr>
            ))}</tbody>
        </table>
    </div>
);

const ReplayLabPanel = ({ selected, label, quotes, decimals }: Props) => {
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState<{ stage: string; done: number; total: number } | null>(null);
    const [report, setReport] = useState<LabReport | null>(null);
    const [error, setError] = useState('');
    const cancelRef = useRef(false);
    const aliveRef = useRef(true);
    const quotesRef = useRef(quotes);
    quotesRef.current = quotes;

    useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; cancelRef.current = true; };
    }, []);

    const run = async () => {
        if (running) return;
        cancelRef.current = false;
        setRunning(true); setError(''); setReport(null);
        try {
            setProgress({ stage: `Fetching ${HISTORY_TICKS.toLocaleString()} ticks per market`, done: 0, total: MARKETS.length });
            const markets: LabMarket[] = [];
            const queue = [...MARKETS];
            let fetched = 0;
            const worker = async () => {
                for (let market = queue.shift(); market && !cancelRef.current; market = queue.shift()) {
                    try {
                        const prices = await PremiumDerivApiService.ticksHistory(market.symbol, HISTORY_TICKS);
                        const places = decimals[market.symbol] ?? market.decimals;
                        const digits = prices.map((price: number) => {
                            try { return digitFromQuote(price, places); } catch { return -1; }
                        }).filter((d: number) => d >= 0);
                        markets.push({ symbol: market.symbol, digits });
                    } catch { /* A market that fails to load is left out; the lab says how many it used. */ }
                    fetched += 1;
                    if (aliveRef.current) setProgress({ stage: `Fetching ${HISTORY_TICKS.toLocaleString()} ticks per market`, done: fetched, total: MARKETS.length });
                }
            };
            await Promise.all([worker(), worker(), worker()]);
            if (cancelRef.current || !aliveRef.current) return;

            const current = quotesRef.current;
            const breakEven = (symbol: string, id: ContractId): number => {
                const q = current[quoteKey(symbol, id)];
                if (q && q.payout > 0) return q.askPrice / q.payout;
                const spec = CONTRACTS.find(c => c.id === id);
                return (spec?.baseline ?? 0.5) / 0.95;
            };
            const realQuotes = Object.keys(current).length;
            const result = await runReplayLab(
                { symbol: selected, markets, breakEven, realQuotes },
                {},
                {
                    onProgress: (stage, done, total) => { if (aliveRef.current) setProgress({ stage, done, total }); },
                    yieldToUi: nextPaint,
                    cancelled: () => cancelRef.current || !aliveRef.current,
                },
            );
            if (result && aliveRef.current) setReport(result);
        } catch (err) {
            if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (aliveRef.current) { setRunning(false); setProgress(null); }
        }
    };

    const stop = () => { cancelRef.current = true; };
    const needed = labMinimumDigits(LAB_DEFAULTS);
    const ratio = progress && progress.total ? Math.min(1, progress.done / progress.total) : 0;

    return (
        <section className='qi-section qi-lab'>
            <div className='qi-section-head'>
                <div><span>09 / REPLAY &amp; OUT-OF-SAMPLE LAB</span><h2>Does any of this predict anything? · {label}</h2></div>
                <small>{HISTORY_TICKS.toLocaleString()} real ticks per market · {LAB_DEFAULTS.shuffles} shuffled copies · needs {needed.toLocaleString()}+ digits</small>
            </div>
            <p className='qi-footnote'>
                Replays the live engine one tick at a time using only digits already seen, then checks what followed. Chance is judged against shuffled copies of the same real digits.
                Deriv&apos;s digits are designed to be random, so &quot;no evidence&quot; is the expected result. Virtual analysis only: nothing here places an order.
            </p>
            <div className='qi-lab-controls'>
                <button type='button' className='qi-lab-run' onClick={() => { void run(); }} disabled={running}>{running ? 'RUNNING…' : report ? 'RUN AGAIN' : 'RUN THE LAB'}</button>
                {running && <button type='button' className='qi-lab-stop' onClick={stop}>CANCEL</button>}
                {progress && <span className='qi-lab-stage'>{progress.stage}</span>}
            </div>
            {progress && <div className='qi-lab-bar' role='progressbar' aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)}><i style={{ width: `${ratio * 100}%` }} /></div>}
            {error && <div className='qi-empty'>{error}</div>}
            {report && (
                <div className='qi-lab-result'>
                    <div className={`qi-lab-headline ${report.headline.tone}`}>{report.headline.text}</div>
                    {report.findings.map(f => (
                        <div className='qi-lab-finding' key={f.id}>
                            <div className='qi-lab-finding-head'><h3>{f.title}</h3><span className={`qi-lab-verdict ${verdictClass(f.verdict)}`}>{f.verdict}</span></div>
                            <p>{f.plain}</p>
                            {f.id === 'danger' && <>
                                <BandTable rows={report.danger.bands} firstLabel='DANGER BAND' />
                                <small className='qi-footnote'>Rank correlation {num(report.danger.rho)} (chance average {num(report.danger.nullRhoMean)}, smallest flaggable {num(report.danger.nullRhoCritical)}). Z is the next window&apos;s excess loss in standard deviations; &quot;bad&quot; means z ≥ 1.</small>
                            </>}
                            {f.id === 'deterioration' && <>
                                <BandTable rows={report.deterioration.levels} firstLabel='ALARM LEVEL' />
                                <small className='qi-footnote'>{report.deterioration.alarmPoints} alarm points vs {report.deterioration.calmPoints} calm. Separation {num(report.deterioration.separation)} sd, p {pval(report.deterioration.p)}. Alarm rate on shuffled copies: {pct(report.deterioration.prevalence.nullMean)}.</small>
                            </>}
                            {f.id === 'watchlist' && <>
                                <ContractTable rows={report.watchlist.summary.byContract} />
                                <small className='qi-footnote'>
                                    {report.watchlist.summary.blocks} blocks · {report.watchlist.summary.opportunities} market-blocks · rule promoted something in {pct(report.watchlist.summary.promotionRate)} on real ticks,
                                    {' '}{pct(report.watchlist.fair.promotionRateMean)} on fair digits (max {pct(report.watchlist.fair.promotionRateMax)}), {pct(report.watchlist.shuffled.promotionRateMean)} on shuffled digits. Fair-die p {pval(report.watchlist.promotionRateP)}.
                                </small>
                            </>}
                        </div>
                    ))}
                    <ul className='qi-lab-limits'>{report.limits.map(l => <li key={l}>{l}</li>)}</ul>
                </div>
            )}
        </section>
    );
};

export default ReplayLabPanel;
