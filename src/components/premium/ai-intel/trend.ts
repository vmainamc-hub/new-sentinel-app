// APEX INTEL rising win-percentage preference: which markets look good right now, judged by whether the share of ticks that WIN the
// contract is CLIMBING. It covers the four contracts Apex Intel trades: Over 2 and Under 7 (main) and Over 3 and Under 6 (recovery).
//
// A reading is the win-digit share in four consecutive blocks of 100 ticks, oldest to newest (the last 400 ticks, no tick counted
// twice). A market is "rising" for a contract when BOTH hold:
//   * the least-squares slope of the four shares is positive and at least TREND_MIN_Z standard errors of fair-digit noise
//     (standard error of the slope = sqrt(p (1 - p) / 100 / Sxx), p = the contract's chance of winning on a fair digit), so a wobble
//     inside the noise is not a climb;
//   * the newest block is not below the average of the three before it, so a climb that has already turned back down is not one.
//
// Three modes. This is a pure re-rank / filter step, in the spirit of the Overlord selection modes:
//   OFF      the list is returned untouched (the very same array): Apex Intel exactly as it was. The default.
//   PREFER   rising markets go first, each group in its original order. Nothing is removed.
//   REQUIRE  only rising markets stay. A trend that cannot be read (under 400 ticks) is not rising: no reading, no trade.
// It can never add a candidate or change an entry, a contract, a stake or a recovery step. The AI guard, the edge gates, the digit
// 1 / 8 rule and every limit still run on whatever it leaves.
//
// Honest limit: Deriv's digits are random. A climbing win share describes the last 400 ticks; it does not raise the chance that the
// next digit wins. On fair digits a market still reads "rising" by luck alone about one time in six (15-16%, measured in trend.spec.ts).
import { type Contract, contractLabel, winningDigits, winProbability } from '@/components/premium/sixfold/bot';

export type TrendMode = 'OFF' | 'PREFER' | 'REQUIRE';
export const TREND_MODES: readonly TrendMode[] = ['OFF', 'PREFER', 'REQUIRE'];
/** A saved setting from before this existed, or anything unrecognised, is OFF. */
export const normalizeTrend = (v: unknown): TrendMode => (v === 'PREFER' || v === 'REQUIRE' ? v : 'OFF');

/** Ticks per block, blocks read, and so the ticks a market needs before its trend can be read. */
export const TREND_BLOCK = 100;
export const TREND_BLOCKS = 4;
export const TREND_MIN_TICKS = TREND_BLOCK * TREND_BLOCKS;
/** The slope must beat fair-digit noise by this many standard errors (a fair market passes the slope test about 16% of the time). */
export const TREND_MIN_Z = 1;

export type TrendRead = {
    /** Win-digit share of each block, oldest first (fractions of 1). */
    blocks: number[];
    /** Least-squares slope, in percentage points per block of 100 ticks. */
    slopePp: number;
    /** That slope in standard errors of fair-digit noise. */
    z: number;
    /** Newest block minus the average of the earlier blocks, in percentage points. */
    newestVsEarlierPp: number;
    rising: boolean;
};

/** The win-percentage trend of one contract on one market, or null when there are too few ticks (or the contract cannot be read). */
export function readTrend(digits: readonly number[], contract: Contract): TrendRead | null {
    if (digits.length < TREND_MIN_TICKS) return null;
    const p = winProbability(contract);
    if (!(p > 0 && p < 1)) return null;
    const win = new Set(winningDigits(contract));
    const tail = digits.slice(-TREND_MIN_TICKS);
    const blocks: number[] = [];
    for (let b = 0; b < TREND_BLOCKS; b += 1) {
        let wins = 0;
        for (let i = b * TREND_BLOCK; i < (b + 1) * TREND_BLOCK; i += 1) if (win.has(tail[i])) wins += 1;
        blocks.push(wins / TREND_BLOCK);
    }
    const xBar = (TREND_BLOCKS - 1) / 2;
    const sBar = blocks.reduce((a, v) => a + v, 0) / TREND_BLOCKS;
    let sxx = 0;
    let sxy = 0;
    blocks.forEach((v, i) => {
        sxx += (i - xBar) ** 2;
        sxy += (i - xBar) * (v - sBar);
    });
    const slope = sxy / sxx;
    const se = Math.sqrt((p * (1 - p)) / TREND_BLOCK / sxx);
    const z = slope / se;
    const earlier = blocks.slice(0, -1).reduce((a, v) => a + v, 0) / (TREND_BLOCKS - 1);
    const newestVsEarlier = blocks[TREND_BLOCKS - 1] - earlier;
    return {
        blocks,
        slopePp: slope * 100,
        z,
        newestVsEarlierPp: newestVsEarlier * 100,
        rising: slope > 0 && z >= TREND_MIN_Z && newestVsEarlier >= 0,
    };
}

/** "62→68→71→75%": the block shares, oldest first. */
export const trendLine = (r: TrendRead): string => `${r.blocks.map(b => Math.round(b * 100)).join('→')}%`;

export type TrendHeldReason = 'no-read' | 'not-rising';
export type TrendHeld = { key: string; market: string; label: string; reason: TrendHeldReason; text: string };

export type TrendSelection<T> = {
    items: T[];
    /** REQUIRE only: each market x contract that was dropped, once, with the reason. */
    held: TrendHeld[];
};

export type TrendOptions<T> = {
    mode: TrendMode;
    contractOf: (item: T) => Contract;
    /** The trend of a contract on a market (null: not readable). */
    readOf: (market: string, contract: Contract) => TrendRead | null;
};

const contractKey = (market: string, c: Contract) => `${market}:${c.side}:${c.param}`;

/**
 * Re-orders (PREFER) or filters (REQUIRE) candidates by the win-percentage trend of their contract. OFF returns the very same array.
 * The result only ever contains items from the input, never new ones, and each item is returned exactly as it came in.
 */
export function applyTrend<T extends { market: string }>(items: readonly T[], o: TrendOptions<T>): TrendSelection<T> {
    if (o.mode === 'OFF') return { items: items as T[], held: [] };
    const rising: T[] = [];
    const rest: T[] = [];
    const held = new Map<string, TrendHeld>();
    for (const item of items) {
        const c = o.contractOf(item);
        const read = o.readOf(item.market, c);
        if (read?.rising) {
            rising.push(item);
            continue;
        }
        rest.push(item);
        const key = contractKey(item.market, c);
        if (o.mode === 'REQUIRE' && !held.has(key)) {
            const label = contractLabel(c);
            held.set(
                key,
                read
                    ? { key, market: item.market, label, reason: 'not-rising', text: `${label} on ${item.market}: win share ${trendLine(read)} is not rising (${read.slopePp >= 0 ? '+' : ''}${read.slopePp.toFixed(1)} pts per ${TREND_BLOCK} ticks, z ${read.z.toFixed(1)}, needs +${TREND_MIN_Z} and the newest block at or above the earlier ones)` }
                    : { key, market: item.market, label, reason: 'no-read', text: `${label} on ${item.market}: needs ${TREND_MIN_TICKS} ticks to read the win % trend` }
            );
        }
    }
    return o.mode === 'PREFER' ? { items: [...rising, ...rest], held: [] } : { items: rising, held: [...held.values()] };
}

/** Counts of held-back markets by reason, for one short log line. */
export const summariseTrend = (held: readonly TrendHeld[]): string => {
    const notRising = held.filter(h => h.reason === 'not-rising').length;
    const noRead = held.length - notRising;
    return [notRising ? `${notRising} not rising` : '', noRead ? `${noRead} without ${TREND_MIN_TICKS} ticks` : ''].filter(Boolean).join(', ');
};
