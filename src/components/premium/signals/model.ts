// Turns the analysis core's single ranking of 90 cells into one card per volatility.
// Nothing is re-scored or re-ordered here: a market's card shows its best loadable cell of that ranking,
// and keeps showing the same contract until another one is clearly better (see pickLead).
import type { MarketIntel, RankedOpportunity } from './core/lib/apex/types';
import { pickEntry } from './entry-runs';

export type RankEntry = { candidate: RankedOpportunity; qualified: boolean; blockers: string[] };

/** The first three have passed every rule; only those with an entry digit can be traded. */
export type CardState = 'ready' | 'signal' | 'forming' | 'near' | 'watch' | 'blocked' | 'scanning';

export type Cell = {
    contractId: string;
    label: string;
    barrier: number;
    side: 'OVER' | 'UNDER';
    winners: number[];
    state: CardState;
    rank: number;
    score: number;
    entryDigit: number | null;
    altDigit: number | null;
    /** Runs replayed for the entry digit, and the share of them won (0–100). */
    entryRuns: number;
    entryRate: number | null;
    window: string;
    /** Share of the last 40 ticks that would have won, 0–100. */
    recent: number | null;
    /** What a fair digit feed gives the contract, 0–100. */
    fair: number;
    blockers: string[];
    /** Hard-stopped by the analysis, whatever its state says. */
    vetoed: boolean;
    /** The analysis's direction reading for this contract: STRONG, MODERATE, WEAK or AGAINST. */
    direction: string | null;
};

export type MarketCard = {
    symbol: string;
    name: string;
    ticks: number;
    digits: number[];
    /** Time of the newest tick, and the usual gap between this market's ticks. */
    lastTickAt: number | null;
    tickSeconds: number | null;
    /** The market's best cell, or null while the market has too little data. */
    lead: Cell | null;
    cells: Cell[];
};

export const RECENT_TICKS = 40;
export const MIN_ANALYSIS_TICKS = 400;

export const isSignal = (state: CardState) => state === 'ready' || state === 'signal';

/** Any signal can be traded or loaded unless it is blocked or its direction reads AGAINST. */
export const canLoad = (cell: Pick<Cell, 'state' | 'vetoed' | 'direction'>) =>
    cell.state !== 'blocked' && !cell.vetoed && cell.direction !== 'AGAINST';

export function recentShare(digits: number[], winners: number[], n = RECENT_TICKS): number | null {
    const last = digits.slice(-n);
    if (last.length < n) return null;
    return Math.round((last.filter(d => winners.includes(d)).length / n) * 100);
}

/** The same order of checks the source scanner uses to label its best cell. */
export function cellState({ candidate: c, qualified, blockers }: RankEntry): CardState {
    if (!qualified) {
        const hard =
            Boolean(c.blocked) ||
            (c.dangerComposition?.total ?? 0) > 45 ||
            (c as { clearance?: { state?: string } }).clearance?.state === 'BLOCKED' ||
            c.finalDecision?.verdict === 'BLOCKED' ||
            blockers.some(b => /DANGER|VETO|HARD|CLEARANCE BLOCKED/.test(b));
        if (hard) return 'blocked';
        return c.nearSignal?.isNearSignal ? 'near' : 'watch';
    }
    // A qualified cell is still not tradable without a validated digit to enter on.
    if (!c.entryPoint?.preferred || c.entryPoint.status === 'INVALIDATED') return 'forming';
    if (c.executionReady) return 'ready';
    const waiting =
        c.entryPoint.status === 'NOT_READY' || c.signal?.waitForEntry || c.entryClearance?.verdict === 'WAIT';
    return waiting ? 'forming' : 'signal';
}

/** The engine packs several reasons into one string: one plain line each. */
export function readableReasons(blockers: string[]): string[] {
    const lines = blockers.flatMap(b => {
        const packed = /^EXECUTION_READY_FAILED \((.*)\)$/s.exec(b);
        return (packed ? packed[1].split(/\.\s*;\s*/) : [b]).map(line => line.trim().replace(/\.+$/, ''));
    });
    return [...new Set(lines.filter(Boolean))];
}

function toCell(entry: RankEntry, digits: number[], previousEntry?: number | null): Cell {
    const c = entry.candidate;
    const state = cellState(entry);
    const decision = c.finalDecision;
    // `state` above still rests on the analysis core's own entry check; only the digit itself comes from the runs.
    const { best, alternative } = pickEntry(digits, c.contract.side, c.contract.winners, previousEntry);
    const blockers = [...entry.blockers];
    if (decision && decision.verdict !== 'CLEARED' && decision.summary && !blockers.includes(decision.summary))
        blockers.push(decision.summary);
    return {
        contractId: c.contract.id,
        label: c.contract.label,
        barrier: c.contract.barrier,
        side: c.contract.side,
        winners: c.contract.winners,
        state,
        rank: c.rank,
        score: Math.round(c.score),
        entryDigit: best.digit,
        altDigit: alternative.digit,
        entryRuns: best.runs,
        entryRate: best.rate === null ? null : Math.round(best.rate * 100),
        window: c.entryPoint?.window?.label ?? '',
        recent: recentShare(digits, c.contract.winners),
        fair: c.contract.winners.length * 10,
        blockers: readableReasons(blockers),
        direction: c.direction?.label ?? null,
        vetoed: Boolean(
            c.blocked ||
            decision?.verdict === 'BLOCKED' ||
            (c as { clearance?: { state?: string } }).clearance?.state === 'BLOCKED' ||
            (c.dangerComposition?.total ?? 0) > 45
        ),
    };
}

/** How useful a cell is on a card: a loadable signal beats a forming one, which beats any other loadable cell. */
function usefulness(cell: Cell): number {
    if (!canLoad(cell)) return 0;
    if (isSignal(cell.state)) return 3;
    return cell.state === 'forming' || cell.state === 'near' ? 2 : 1;
}

/** `cells` in ranking order. The contract already on the card stays unless another is strictly more useful. */
export function pickLead(cells: Cell[], previousId?: string): Cell | null {
    if (!cells.length) return null;
    const best = cells.reduce((top, cell) => (usefulness(cell) > usefulness(top) ? cell : top));
    const previous = cells.find(c => c.contractId === previousId);
    return previous && usefulness(previous) >= usefulness(best) ? previous : best;
}

/** The usual seconds between ticks, read from the feed itself (median of the latest gaps). */
export function tickSeconds(times: number[]): number | null {
    const recent = times.slice(-21);
    const gaps = recent
        .slice(1)
        .map((t, i) => t - recent[i])
        .sort((a, b) => a - b);
    return gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)] / 1000) || null : null;
}

/** `entries` must be in ranking order. Cards come back in the order of `intels`. */
export function buildCards(
    intels: MarketIntel[],
    entries: RankEntry[],
    getDigits: (symbol: string) => number[],
    getTickTimes: (symbol: string) => number[] = () => [],
    previousLead: (symbol: string) => string | undefined = () => undefined,
    previousEntry: (symbol: string, contractId: string) => number | null | undefined = () => undefined
): MarketCard[] {
    return intels.map(intel => {
        const digits = getDigits(intel.symbol);
        const enough = intel.dataState === 'OK' && digits.length >= MIN_ANALYSIS_TICKS;
        const cells = enough
            ? entries
                  .filter(e => e.candidate.symbol === intel.symbol)
                  .map(e => toCell(e, digits, previousEntry(intel.symbol, e.candidate.contract.id)))
            : [];
        const times = getTickTimes(intel.symbol);
        return {
            symbol: intel.symbol,
            name: intel.name,
            ticks: digits.length,
            digits: digits.slice(-RECENT_TICKS),
            lastTickAt: times[times.length - 1] ?? null,
            tickSeconds: tickSeconds(times),
            lead: pickLead(cells, previousLead(intel.symbol)),
            cells,
        };
    });
}
