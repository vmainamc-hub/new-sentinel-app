// TWIN TRADER ENGINE. Pure and framework-free.
//
// Six contracts (Rise, Fall, Even, Odd, Over 3, Under 6), each read on every market through the engines the other tools
// already use. The recent win percentage is shown, but it is only one input to the verdict.
//
//   Over 3 / Under 6  the whole Oracle Over/Under reader (speed, edge digits, barrier, digit psychology, bars, losing risk,
//                     Pulse, Kalman, special digits, Sixfold pressure, multi-window, meter, viability, Apex regime)
//   Even / Odd        Oracle's Even/Odd board rules, Overlord's latest-ticks evidence, digit catch-up psychology,
//                     Sixfold losing/winning pressure, Apex regime, and the outcome engines below
//   Rise / Fall       Overlord's indicator votes (trend) or reversal psychology on 5-tick bars, latest-ticks evidence,
//                     and the outcome engines below
//   Outcome engines   Pulse, Kalman, multi-window and meter, run on the contract's win/loss series
//
// A HARD layer that fails vetoes the contract. STRONG = every required layer agrees. BEST = nothing vetoes it.
//
// By default none of these vetoes a trade: the "recent percentage" rule (readRecent) buys on how often the contract has
// won lately. The engines above run when the operator picks "App engines".
//
// Honest limit: Deriv synthetic ticks are random. These engines filter and rank what a market has been doing; they do not
// change the odds of the next tick.
import { classifyRegime } from '../ai-intel/analysis';
import { lookAtDigit } from '../hub360/oracle/digit-psychology';
import { readEvenOdd } from '../hub360/oracle/even-odd';
import { readOverUnder } from '../hub360/oracle/over-under';
import { digitEvidence, moveEvidence } from '../overlord-engine/evidence';
import { type Candle, readReversalVotes, readVotes, scoreSide } from '../overlord-engine/rise-fall';
import { judgeHealth, readHealth } from '../sentinel/edge/kalman';
import { readContract } from '../sentinel/pulse';
import type { Contract } from '../sixfold/bot';
import {
    losingSidePressure,
    multiWindowGate,
    multiWindowHealth,
    pressureGate,
    winningSideGate,
    winningSidePressure,
} from '../sixfold/pressure';
import { regimeCell } from '../sixfold/regime';

export type TwinId = 'RISE' | 'FALL' | 'EVEN' | 'ODD' | 'OVER3' | 'UNDER6';

export type TwinContract = { id: TwinId; label: string; type: string; barrier?: number };

export const TWIN_CONTRACTS: readonly TwinContract[] = [
    { id: 'RISE', label: 'Rise', type: 'CALL' },
    { id: 'FALL', label: 'Fall', type: 'PUT' },
    { id: 'EVEN', label: 'Even', type: 'DIGITEVEN' },
    { id: 'ODD', label: 'Odd', type: 'DIGITODD' },
    { id: 'OVER3', label: 'Over 3', type: 'DIGITOVER', barrier: 3 },
    { id: 'UNDER6', label: 'Under 6', type: 'DIGITUNDER', barrier: 6 },
];

export const twinContract = (id: TwinId) => TWIN_CONTRACTS.find(c => c.id === id)!;

export type RiseFallStyle = 'trend' | 'reversal';

export type TwinLayer = {
    engine: string;
    label: string;
    ok: boolean;
    hard: boolean;
    required: boolean;
    score: number;
    weight: number;
    detail: string;
};

export type TwinRead = {
    id: TwinId;
    label: string;
    symbol: string;
    /** Share of the last RATE_WINDOW ticks that would have won. */
    rate: number;
    score: number;
    tier: 'STRONG' | 'BEST' | null;
    vetoReason: string;
    layers: TwinLayer[];
};

export const RATE_WINDOW = 1000;
export const MIN_TICKS = 500;
export const BAR_TICKS = 5;

/** The digit contract behind a Twin contract (null for Rise / Fall). */
export const digitContract = (id: TwinId): Contract | null => {
    if (id === 'EVEN' || id === 'ODD') return { side: id, param: 0 };
    if (id === 'OVER3') return { side: 'OVER', param: 3 };
    if (id === 'UNDER6') return { side: 'UNDER', param: 6 };
    return null;
};

/**
 * Win / loss history as a digit series the outcome engines understand: 0 = won, 9 = lost, read as "Under 5" (fair 50%).
 * A price that did not move is a loss for both Rise and Fall.
 */
export function outcomeSeries(id: TwinId, digits: readonly number[], prices: readonly number[]): number[] {
    const c = twinContract(id);
    if (id === 'RISE' || id === 'FALL') {
        const out: number[] = [];
        for (let i = 1; i < prices.length; i++) {
            const won = id === 'RISE' ? prices[i] > prices[i - 1] : prices[i] < prices[i - 1];
            out.push(won ? 0 : 9);
        }
        return out;
    }
    return digits.map(d => {
        const won =
            id === 'EVEN' ? d % 2 === 0 : id === 'ODD' ? d % 2 === 1 : id === 'OVER3' ? d > c.barrier! : d < c.barrier!;
        return won ? 0 : 9;
    });
}

const winRate = (series: readonly number[]) => {
    const w = series.slice(-RATE_WINDOW);
    return w.length ? w.filter(d => d === 0).length / w.length : 0;
};

export function barsFromPrices(prices: readonly number[], size = BAR_TICKS): Candle[] {
    const out: Candle[] = [];
    // Aligned to the newest tick, so the last bar always ends now.
    for (let i = prices.length % size; i + size <= prices.length; i += size) {
        const w = prices.slice(i, i + size);
        out.push({ open: w[0], close: w[size - 1], high: Math.max(...w), low: Math.min(...w), time: i });
    }
    return out;
}

const layer = (
    engine: string,
    label: string,
    ok: boolean,
    score: number,
    weight: number,
    detail: string,
    opts: { hard?: boolean; required?: boolean } = {}
): TwinLayer => ({ engine, label, ok, score, weight, detail, hard: !!opts.hard, required: opts.required ?? true });

const FIFTY: Contract = { side: 'UNDER', param: 5 };

/** Pulse, Kalman, multi-window and meter on the contract's own win/loss history. */
function outcomeLayers(symbol: string, series: readonly number[]): TwinLayer[] {
    const pulse = readContract(symbol, series, FIFTY);
    const health = readHealth(series, FIFTY);
    const call = judgeHealth(health, { hunter: false, recovering: false });
    const multi = multiWindowHealth(series, FIFTY);
    const meter = regimeCell(symbol, series, FIFTY);
    return [
        layer(
            'Sentinel AI',
            'Pulse across windows',
            pulse.tier !== null,
            pulse.score,
            0.1,
            `${pulse.agree} of 4 windows above 50%`
        ),
        layer(
            'Sentinel AI',
            'Kalman health',
            call.allow,
            health.ready ? Math.max(0, Math.min(100, 50 + call.rank * 12.5)) : 50,
            0.08,
            health.ready ? `filtered ${(health.level * 100).toFixed(1)}%, ${health.trend}` : 'warming up',
            { hard: !call.allow }
        ),
        layer(
            'Sixfold',
            'Healthy from 60 to 480 ticks',
            multiWindowGate(multi).ok,
            multi.verdict === 'CONSISTENT' ? 100 : 35,
            0.08,
            multi.verdict.toLowerCase()
        ),
        layer(
            'Sixfold',
            'Meter is not cold',
            !meter || meter.state !== 'COLD',
            meter ? meter.strength : 50,
            0.08,
            meter ? `${meter.state.toLowerCase()}, last 30 won ${(meter.rate * 100).toFixed(0)}%` : 'not enough ticks',
            { hard: meter?.state === 'COLD' }
        ),
    ];
}

function parityLayers(digits: readonly number[], id: 'EVEN' | 'ODD'): TwinLayer[] {
    const contract: Contract = { side: id, param: 0 };
    const board = readEvenOdd(digits, id);
    const evidence = digitEvidence(digits, id);

    // Digit psychology (catch-up): low digits that are rising are the live side.
    const wanted = id === 'EVEN' ? 0 : 1;
    const looks = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(d => lookAtDigit(digits, d));
    const winRising = looks.filter(l => l.digit % 2 === wanted && l.move === 'RISING').length;
    const loseWaking = looks.filter(l => l.digit % 2 !== wanted && (l.move === 'RISING' || l.starved)).length;
    const loaded = winRising === 0 && loseWaking > 0;

    const losing = losingSidePressure(digits, contract);
    const winning = winningSidePressure(digits, contract);
    const regime = classifyRegime(digits, contract);
    return [
        layer(
            'Oracle',
            'Even / Odd board rules',
            !!board && board.passed >= 4,
            board ? board.score : 0,
            0.22,
            board ? `${board.passed} of ${board.total} rules` : 'not enough ticks'
        ),
        layer(
            'Overlord',
            'Latest ticks show the side',
            evidence.ok,
            (evidence.count / evidence.window) * 100,
            0.12,
            evidence.text
        ),
        layer(
            'Oracle',
            'Digit psychology',
            !loaded && winRising > loseWaking,
            loaded ? 0 : Math.max(0, Math.min(100, 50 + 12 * (winRising - loseWaking))),
            0.14,
            `${winRising} winning digits rising, ${loseWaking} losing digits waking`,
            { hard: loaded }
        ),
        layer(
            'Sixfold',
            'Losing side is quiet',
            pressureGate(losing).ok,
            losing.measurable ? 100 - losing.index : 50,
            0.08,
            losing.state.toLowerCase(),
            { hard: losing.verdict === 'SUPPRESS' }
        ),
        layer(
            'Sixfold',
            'Winning side is building',
            winningSideGate(winning).ok,
            winning.state === 'RISING' ? 100 : winning.state === 'DORMANT' ? 45 : 10,
            0.08,
            winning.state.toLowerCase(),
            { required: false }
        ),
        layer(
            'Apex Intel',
            'Regime is stable',
            regime.regime !== 'UNSTABLE' && regime.regime !== 'CHANGING',
            regime.regime === 'STABLE' ? 100 : regime.regime === 'UNSTABLE' ? 0 : 55,
            0.06,
            regime.reason,
            { hard: regime.regime === 'UNSTABLE' }
        ),
    ];
}

function priceLayers(prices: readonly number[], id: 'RISE' | 'FALL', style: RiseFallStyle): TwinLayer[] {
    const candles = barsFromPrices(prices);
    const reversal = style === 'reversal' ? readReversalVotes(candles) : null;
    const votes = style === 'reversal' ? (reversal?.votes ?? null) : readVotes(candles);
    if (!votes) return [layer('Overlord', 'Enough price history', false, 0, 1, 'collecting prices', { hard: true })];
    const s = scoreSide(votes, id);
    // A reversal is only a reversal when the market was moving the other way.
    const pointed = style === 'trend' || (reversal!.prior !== null && reversal!.prior !== id);
    // On 5-tick bars three indicators rarely line up, so two (with more for than against) may trade as a fair read and
    // three are needed for a strong one. A reversal always needs three.
    const majority = pointed && s.agree > s.against;
    const agrees = majority && s.agree >= 3;
    const blocked = !(majority && s.agree >= (style === 'trend' ? 2 : 3));
    const layers = [
        layer(
            'Overlord',
            style === 'trend' ? 'Indicators agree with the side' : 'Reversal psychology: the move is tiring',
            agrees,
            pointed ? Math.min(100, 40 + 15 * (s.agree - s.against)) : 0,
            0.34,
            pointed ? `${s.agree} for, ${s.against} against, of ${votes.length}` : 'no opposite move to reverse',
            { hard: blocked }
        ),
    ];
    // Latest-tick dominance belongs to the trend style; a reversal is bought while the old move is still on the tape.
    if (style === 'trend') {
        const evidence = moveEvidence(prices, id);
        layers.push(
            layer(
                'Overlord',
                'Latest ticks show the side',
                evidence.ok,
                (evidence.count / evidence.window) * 100,
                0.2,
                evidence.text
            )
        );
    }
    return layers;
}

/** Win share a random market gives each contract. Over 3 and Under 6 each win on six digits of ten. */
export const fairRate = (id: TwinId) => (id === 'OVER3' || id === 'UNDER6' ? 0.6 : 0.5);

export type Recent = {
    /** How many of the latest ticks are counted. */
    window: number;
    /** Percentage points above the fair rate the contract must have reached. */
    margin: number;
};

/** The recent percentage rule: one layer, no engines. */
function readRecent(symbol: string, series: readonly number[], id: TwinId, { window, margin }: Recent): TwinRead {
    const last = series.slice(-window);
    const won = last.filter(d => d === 0).length;
    const rate = last.length ? won / last.length : 0;
    const need = fairRate(id) * 100 + margin;
    const ok = rate * 100 >= need - 1e-9;
    // 50 = fair, so contracts with different fair rates compare by how far above fair they are.
    const score = Math.round(Math.max(0, Math.min(100, 50 + (rate - fairRate(id)) * 500)) * 10) / 10;
    const detail = `won ${won} of the last ${last.length} ticks (${(rate * 100).toFixed(1)}%), needs ${need}%`;
    const layers = [layer('Twin Trader', 'Recent percentage', ok, score, 1, detail, { hard: true })];
    return {
        id,
        label: twinContract(id).label,
        symbol,
        rate,
        score,
        layers,
        tier: ok ? 'STRONG' : null,
        vetoReason: ok ? '' : `Recent percentage: ${detail}`,
    };
}

export function readTwin(
    symbol: string,
    digits: readonly number[],
    prices: readonly number[],
    id: TwinId,
    style: RiseFallStyle = 'trend',
    recent?: Recent
): TwinRead | null {
    const isPrice = id === 'RISE' || id === 'FALL';
    if (digits.length < MIN_TICKS || (isPrice && prices.length < MIN_TICKS)) return null;
    const series = outcomeSeries(id, digits, prices);
    if (recent) return readRecent(symbol, series, id, recent);
    const rate = winRate(series);
    const label = twinContract(id).label;

    if (id === 'OVER3' || id === 'UNDER6') {
        const read = readOverUnder(symbol, digits, digitContract(id)!);
        if (!read) return null;
        return {
            id,
            label,
            symbol,
            rate,
            score: read.score,
            tier: read.tier,
            vetoReason: read.vetoReason,
            layers: read.layers.map(l => ({
                engine: l.engine,
                label: l.label,
                ok: l.ok,
                hard: l.hard,
                required: l.required,
                score: l.score,
                weight: l.weight,
                detail: l.detail,
            })),
        };
    }

    const layers = [
        ...(isPrice ? priceLayers(prices, id, style) : parityLayers(digits, id)),
        // Outcome engines read trend, so they do not judge a reversal entry.
        ...(isPrice && style === 'reversal' ? [] : outcomeLayers(symbol, series)),
    ];
    const total = layers.reduce((t, l) => t + l.weight, 0);
    const score = Math.round((layers.reduce((t, l) => t + l.weight * l.score, 0) / total) * 10) / 10;
    const hard = layers.find(l => l.hard && !l.ok);
    return {
        id,
        label,
        symbol,
        rate,
        score,
        layers,
        tier: hard ? null : layers.every(l => !l.required || l.ok) ? 'STRONG' : 'BEST',
        vetoReason: hard ? `${hard.engine}: ${hard.label.toLowerCase()} failed (${hard.detail})` : '',
    };
}

export type Quality = 'strong' | 'balanced';
/** Lowest engine score a BEST (not fully agreed) read may trade at. */
export const BEST_MIN_SCORE = 60;

export const tradable = (r: TwinRead, quality: Quality) =>
    r.tier === 'STRONG' || (quality === 'balanced' && r.tier === 'BEST' && r.score >= BEST_MIN_SCORE);

/** Strongest first: STRONG, then BEST, then vetoed; by score inside each. */
export const compareReads = (a: TwinRead, b: TwinRead) => {
    const rank = (r: TwinRead) => (r.tier === 'STRONG' ? 2 : r.tier === 'BEST' ? 1 : 0);
    return rank(b) - rank(a) || b.score - a.score || b.rate - a.rate;
};
