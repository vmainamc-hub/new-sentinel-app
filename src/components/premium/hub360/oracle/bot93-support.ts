// BOT 93 SUPPORT FOR ORACLE (Over/Under). Pure and framework-free.
//
// Bot 93 Gate watches 13 markets all day and keeps, per market, the things Oracle's own engines do not have:
//   * six one-tick OBSERVERS (Under 6/7/8, Over 1/2/3) that settle paired, non-overlapping trades on the real tick stream,
//     so they say what each contract has ACTUALLY paid recently, not what a digit share suggests;
//   * the Bot 93 market verdict (FAVOURABLE / NEUTRAL / HOSTILE) built from the Masika score, the lower-digit regime,
//     digit-mix shift, CUSUM of losses, loss acceleration, fluctuation, danger and recent Under 7 health;
//   * the Bot 93 ENTRY pattern (a win, then a loss, then two wins in a row, within 20 ticks) and the market's red / rising digit.
//
// This file turns one Bot 93 market row into ONE Oracle layer (ok / hard / score / reason) plus a small note the screen can show
// beside the entry digit. It never buys anything and never starts Bot 93.
//
// Where it applies:
//   UNDER 6, 7, 8  the whole Bot 93 verdict applies (it is an Under 7 bot). HOSTILE is a hard veto.
//   UNDER 5        the verdict informs the score; it never vetoes.
//   OVER 1 to 4    Bot 93 says "lower digits leading", which is not evidence for Over. Only the side-neutral checks (digit-mix
//                  shift, fluctuation) and the Over observer results count, and nothing here ever vetoes an Over contract.
//
// Honest limit: Deriv digits are random. Observer results describe what already happened; they do not make the next trade
// more likely to win.
import type { Contract } from '../../sixfold/bot';

export type Bot93Observer = {
    id: string;
    trades: number;
    recentTrades: number;
    /** Win rate (%) over the observer's recent window, null when there is none. */
    recentRate: number | null;
    /** Win rate (%) a fair last digit gives this contract. */
    baseline: number;
    /** Win rate (%) needed to break even at the assumed payout. */
    breakEven: number;
};

export type Bot93Check = { id: string; passed: boolean; blocking: boolean; label: string; detail: string };

/** The part of a Bot 93 monitor market row this file reads. */
export type Bot93Row = {
    symbol: string;
    state: string; // FAVOURABLE | NEUTRAL | HOSTILE | COLLECTING
    stale: boolean;
    scorePct: number;
    danger: number | null;
    redDigit: number | null;
    riseDigit: number | null;
    entryNow: boolean;
    replay: { state: string; fired: boolean; wait: number; streak: number; losses: number } | null;
    checks: Bot93Check[];
    observers: Bot93Observer[];
    summary?: string;
};

export type Bot93Snapshot = { running: boolean; markets: Bot93Row[] } | null | undefined;

/** What the screen can show beside the entry digit. */
export type Bot93Note = {
    verdict: string;
    scorePct: number;
    /** Bot 93's own entry pattern, only for Under contracts (it is an Under 7 pattern). */
    entry: 'CONFIRMED' | 'WAITING' | 'NONE' | null;
    entryDetail: string;
    redDigit: number | null;
    riseDigit: number | null;
    /** The contract's own observer, when Bot 93 keeps one. */
    observer: { rate: number; trades: number; baseline: number; breakEven: number } | null;
    /** Among Bot 93's observers on the same side, the barrier that has paid best against break-even. */
    bestBarrier: { barrier: number; rate: number; margin: number } | null;
};

export type Bot93Support = {
    ok: boolean;
    hard: boolean;
    /** 0-100 */
    score: number;
    detail: string;
    note: Bot93Note;
};

/** Observer results needed before a contract's own observer counts. */
export const BOT93_MIN_OBSERVED = 30;

const clamp = (x: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, x));
const observerId = (c: Contract) => `${c.side.toLowerCase()}${c.param}`;
const f1 = (x: number) => x.toFixed(1);
/** Checks that do not depend on which side of the digits the contract is on. */
const SIDE_NEUTRAL = new Set(['shift', 'calm']);

const sideObservers = (row: Bot93Row, side: string) => row.observers.filter(o => o.id.startsWith(side.toLowerCase()));

const bestBarrier = (row: Bot93Row, side: string): Bot93Note['bestBarrier'] => {
    let best: Bot93Note['bestBarrier'] = null;
    for (const o of sideObservers(row, side)) {
        if (o.recentRate === null || o.recentTrades < BOT93_MIN_OBSERVED) continue;
        const margin = o.recentRate - o.breakEven;
        const barrier = Number(o.id.replace(/\D/g, ''));
        if (!best || margin > best.margin) best = { barrier, rate: o.recentRate, margin };
    }
    return best;
};

/**
 * One Bot 93 market row, read for one contract. Returns null when Bot 93 has nothing usable for the market (no row, stale,
 * still collecting): Oracle then simply scores the contract without this layer.
 */
export function readBot93Support(row: Bot93Row | null | undefined, contract: Contract): Bot93Support | null {
    if (!row || row.stale || row.state === 'COLLECTING') return null;
    if (contract.side !== 'OVER' && contract.side !== 'UNDER') return null;
    const under = contract.side === 'UNDER';
    const authoritative = under && contract.param >= 6; // Bot 93 is an Under 7 bot
    const parts: string[] = [];
    let score = 50;
    let ok = true;

    // 1) The market verdict.
    if (under) {
        const verdictScore = row.state === 'FAVOURABLE' ? 100 : row.state === 'HOSTILE' ? 0 : 55;
        score = verdictScore;
        ok = row.state !== 'HOSTILE';
        parts.push(`Bot 93 calls this market ${row.state.toLowerCase()} (score ${row.scorePct}%, danger ${row.danger ?? '–'}/100)`);
        if (row.state === 'HOSTILE') {
            const why = row.checks.find(c => c.blocking && !c.passed);
            if (why) parts.push(`${why.label.toLowerCase()}: ${why.detail}`);
        }
    } else {
        const neutral = row.checks.filter(c => SIDE_NEUTRAL.has(c.id));
        const failed = neutral.filter(c => !c.passed);
        score = neutral.length ? clamp(100 - (failed.length / neutral.length) * 80) : 50;
        ok = failed.length === 0;
        parts.push(
            failed.length
                ? `Bot 93 flags the digit mix: ${failed.map(c => `${c.label.toLowerCase()} (${c.detail})`).join('; ')}`
                : 'Bot 93 sees no sudden shift or wild swings in the digit mix'
        );
    }

    // 2) What this contract has actually paid on paired ticks.
    const obs = row.observers.find(o => o.id === observerId(contract));
    let observer: Bot93Note['observer'] = null;
    if (obs && obs.recentRate !== null && obs.recentTrades >= BOT93_MIN_OBSERVED) {
        const gap = obs.recentRate - obs.baseline;
        const settled = clamp(50 + gap * 5); // +-10 points of win rate around fair moves the read from 0 to 100
        score = round1((score + settled) / 2);
        observer = { rate: obs.recentRate, trades: obs.recentTrades, baseline: obs.baseline, breakEven: obs.breakEven };
        if (gap < -5) ok = false;
        parts.push(`its ${contract.side === 'OVER' ? 'Over' : 'Under'} ${contract.param} observer won ${f1(obs.recentRate)}% of the last ${obs.recentTrades} (fair ${f1(obs.baseline)}%, break-even ${f1(obs.breakEven)}%)`);
    } else if (obs) {
        parts.push(`its ${contract.side === 'OVER' ? 'Over' : 'Under'} ${contract.param} observer has only ${obs.recentTrades} recent results so far`);
    }

    // 3) Entry timing: Bot 93's own pattern, Under only.
    let entry: Bot93Note['entry'] = null;
    let entryDetail = '';
    if (under && row.replay) {
        if (row.entryNow || row.replay.fired) {
            entry = 'CONFIRMED';
            entryDetail = 'Bot 93 entry pattern confirmed on the latest tick';
        } else if (/WAITING/.test(row.replay.state)) {
            entry = 'WAITING';
            entryDetail = `Bot 93 is waiting for its pattern (${row.replay.state.toLowerCase()}, ${row.replay.wait}/20 ticks)`;
        } else {
            entry = 'NONE';
            entryDetail = 'Bot 93 has no entry pattern running on this market';
        }
    }

    const hard = authoritative && row.state === 'HOSTILE';
    return {
        ok,
        hard,
        score: round1(clamp(score)),
        detail: parts.join('; '),
        note: {
            verdict: row.state,
            scorePct: row.scorePct,
            entry,
            entryDetail,
            redDigit: row.redDigit,
            riseDigit: row.riseDigit,
            observer,
            bestBarrier: bestBarrier(row, contract.side),
        },
    };
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** Index a Bot 93 snapshot by market, dropping rows Oracle must not use. Returns {} when Bot 93 is off or has no data. */
export function bot93Rows(snapshot: Bot93Snapshot): Record<string, Bot93Row> {
    const out: Record<string, Bot93Row> = {};
    if (!snapshot || !snapshot.running || !Array.isArray(snapshot.markets)) return out;
    for (const row of snapshot.markets) if (row && typeof row.symbol === 'string') out[row.symbol] = row;
    return out;
}
