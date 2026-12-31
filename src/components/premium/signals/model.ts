// Turns the analysis core's single ranking of 90 cells into one card per volatility.
// Nothing is re-scored or re-ordered here: a market's card is its highest-placed cell in that ranking.
import type { MarketIntel, RankedOpportunity } from './core/lib/apex/types';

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
    entryConfidence: number;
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

function toCell(entry: RankEntry, digits: number[]): Cell {
    const c = entry.candidate;
    const state = cellState(entry);
    const decision = c.finalDecision;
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
        entryDigit: c.entryPoint?.preferred?.digit ?? null,
        altDigit: c.entryPoint?.alternative?.digit ?? null,
        entryConfidence: Math.round(c.entryPoint?.confidence ?? 0),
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

/** `entries` must be in ranking order. Cards come back in the order of `intels`. */
export function buildCards(
    intels: MarketIntel[],
    entries: RankEntry[],
    getDigits: (symbol: string) => number[]
): MarketCard[] {
    return intels.map(intel => {
        const digits = getDigits(intel.symbol);
        const enough = intel.dataState === 'OK' && digits.length >= MIN_ANALYSIS_TICKS;
        const cells = enough
            ? entries.filter(e => e.candidate.symbol === intel.symbol).map(e => toCell(e, digits))
            : [];
        return {
            symbol: intel.symbol,
            name: intel.name,
            ticks: digits.length,
            digits: digits.slice(-RECENT_TICKS),
            lead: cells[0] ?? null,
            cells,
        };
    });
}
