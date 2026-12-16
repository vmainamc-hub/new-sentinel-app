// ORACLE DIGIT PSYCHOLOGY: two operator rules that sit on top of the edge-digit rule. Pure and framework-free.
//
// 1. BARRIER RULE. The barrier digit of the contract (the 2 in Over 2, the 7 in Under 7) must never sit under 10% of the board,
//    and while it is above 10% it must never be increasing. Both are hard: a contract that breaks either is never signalled.
//
// 2. CATCH-UP RULE (digit psychology). Deriv digits do not follow the crowd. A digit that already holds a high share gets ignored;
//    a digit with a small share is the one that tends to rise. So a side is read by its LOW digits that are rising:
//      winning side = the digits that win the contract (3-9 for Over 2, 0-6 for Under 7)
//      losing side  = the digits that lose it, the barrier included (0-2 for Over 2, 7-9 for Under 7)
//    HEATING  a losing digit is increasing, or sits under the fair 10% share and so is at risk of rising.
//    DULL     no winning digit is increasing.
//    A contract is NEVER signalled when the winning side is DULL while the losing side is HEATING: the digits that would pay are
//    calm, the digits that would lose it are the ones about to wake up.
//    A contract is only STRONG when the losing side is clean (nothing increasing, nothing starved) and a winning digit is
//    increasing; a winning digit that is both under 10% and increasing is the catch-up the rule is looking for.
//
// "Board" is the last 1,000 ticks and a digit is increasing when its share of the newest 200 ticks is above its board share by
// more than 0.5 points (the same measure as ./edge-digits). RAPID means 1.5 points or more.
//
// Honest limit: Deriv digits are generated randomly. A small share does not make a digit more likely on the next tick; this
// rule describes what the board has been doing and filters out the moments the operator's psychology says are costly.
import type { Contract } from '../../sixfold/bot';
import { EDGE_BOARD_TICKS, EDGE_MOVE_PP, EDGE_RECENT_TICKS, type EdgeMove } from './edge-digits';

/** Fair share of one digit, %. A digit under it is "starved", a digit at or over it is "well fed". */
export const FAIR_PCT = 10;
/** Increase of the newest ticks over the board that counts as rapid, in points. */
export const RAPID_PP = 1.5;

export type DigitLook = {
    digit: number;
    /** Share of the board, %. */
    pct: number;
    /** Share of the newest ticks, %. */
    recentPct: number;
    /** recentPct - pct, in points. */
    drift: number;
    move: EdgeMove;
    /** Under the fair share. */
    starved: boolean;
    /** Increasing by RAPID_PP or more. */
    rapid: boolean;
};

const shareOf = (xs: readonly number[], digit: number): number => {
    let n = 0;
    for (const d of xs) if (d === digit) n += 1;
    return xs.length ? (n / xs.length) * 100 : 0;
};

export function lookAtDigit(series: readonly number[], digit: number): DigitLook {
    const board = series.slice(-EDGE_BOARD_TICKS);
    const recent = board.slice(-EDGE_RECENT_TICKS);
    const pct = shareOf(board, digit);
    const recentPct = shareOf(recent, digit);
    const drift = recentPct - pct;
    const move: EdgeMove = drift > EDGE_MOVE_PP + 1e-9 ? 'RISING' : drift < -EDGE_MOVE_PP - 1e-9 ? 'FALLING' : 'FLAT';
    return {
        digit,
        pct,
        recentPct,
        drift,
        move,
        starved: pct < FAIR_PCT - 1e-9,
        rapid: drift >= RAPID_PP - 1e-9,
    };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 1. Barrier rule

export type BarrierRead = {
    digit: number;
    pct: number;
    recentPct: number;
    move: EdgeMove;
    /** At or above 10%. */
    shareOk: boolean;
    /** Not increasing. */
    moveOk: boolean;
    pass: boolean;
    /** 0-100. */
    score: number;
    detail: string;
};

export function readBarrier(series: readonly number[], contract: Contract): BarrierRead {
    const look = lookAtDigit(series, contract.param);
    const shareOk = look.pct >= FAIR_PCT - 1e-9;
    const moveOk = look.move !== 'RISING';
    const words = { RISING: 'increasing', FALLING: 'falling', FLAT: 'steady' } as const;
    // A barrier that is falling is worth more than one that is merely holding still.
    const score = shareOk && moveOk ? (look.move === 'FALLING' ? 100 : 80) : shareOk ? 25 : 0;
    const why = !shareOk ? ' (under 10%, never allowed)' : !moveOk ? ' (increasing, never allowed)' : '';
    return {
        digit: look.digit,
        pct: look.pct,
        recentPct: look.recentPct,
        move: look.move,
        shareOk,
        moveOk,
        pass: shareOk && moveOk,
        score,
        detail: `barrier digit ${look.digit}: ${look.pct.toFixed(1)}% ${words[look.move]}${why}`,
    };
}

// ---------------------------------------------------------------------------------------------------------------------------
// 2. Catch-up rule

export type PsychologyVerdict =
    /** Winning side dull and losing side heating: never signalled. */
    | 'LOSING_LOADED'
    /** Both sides are moving: the losing side is heating but the winning side is waking up too. */
    | 'CONTESTED'
    /** Losing side clean, but no winning digit is increasing: nothing is catching up. */
    | 'FLAT'
    /** Losing side clean and a winning digit is increasing. */
    | 'WINNING_CATCH_UP';

export type SideLook = {
    digits: DigitLook[];
    increasing: number[];
    starved: number[];
    /** Starved AND increasing. */
    catchingUp: number[];
    rapid: number[];
    /** Sum of the points each digit is under its fair share. */
    deficit: number;
    /** Net drift of the side's digits, in points. */
    momentum: number;
};

export type PsychologyRead = {
    verdict: PsychologyVerdict;
    winning: SideLook;
    losing: SideLook;
    /** Winning side: no digit increasing. */
    dull: boolean;
    /** Losing side: a digit is increasing or starved. */
    heating: boolean;
    /** Verdict is LOSING_LOADED. */
    veto: boolean;
    /** Verdict is WINNING_CATCH_UP. */
    pass: boolean;
    /** 0-100. */
    score: number;
    detail: string;
};

const sideOf = (series: readonly number[], digits: readonly number[]): SideLook => {
    const looks = digits.map(d => lookAtDigit(series, d));
    return {
        digits: looks,
        increasing: looks.filter(l => l.move === 'RISING').map(l => l.digit),
        starved: looks.filter(l => l.starved).map(l => l.digit),
        catchingUp: looks.filter(l => l.starved && l.move === 'RISING').map(l => l.digit),
        rapid: looks.filter(l => l.rapid).map(l => l.digit),
        deficit: looks.reduce((t, l) => t + Math.max(0, FAIR_PCT - l.pct), 0),
        momentum: looks.reduce((t, l) => t + l.drift, 0),
    };
};

/** The digits that win and lose a contract, the barrier counting as a losing digit. */
export function contractSides(contract: Contract): { winning: number[]; losing: number[] } {
    const all = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    return contract.side === 'OVER'
        ? { winning: all.filter(d => d > contract.param), losing: all.filter(d => d <= contract.param) }
        : { winning: all.filter(d => d < contract.param), losing: all.filter(d => d >= contract.param) };
}

const list = (ds: readonly number[]) => (ds.length ? ds.join(', ') : 'none');

export function readPsychology(series: readonly number[], contract: Contract): PsychologyRead {
    const sides = contractSides(contract);
    const winning = sideOf(series, sides.winning);
    const losing = sideOf(series, sides.losing);
    const dull = winning.increasing.length === 0;
    const heating = losing.increasing.length > 0 || losing.starved.length > 0;

    const verdict: PsychologyVerdict = heating
        ? dull
            ? 'LOSING_LOADED'
            : 'CONTESTED'
        : winning.increasing.length > 0
          ? 'WINNING_CATCH_UP'
          : 'FLAT';

    // Catch-up on the winning side is the sign the rule wants; a rapid one is worth most.
    const catchUp = Math.min(3, winning.catchingUp.length) * 8 + Math.min(2, winning.rapid.length) * 3;
    const score =
        verdict === 'WINNING_CATCH_UP'
            ? Math.min(100, 70 + catchUp)
            : verdict === 'FLAT'
              ? 45
              : verdict === 'CONTESTED'
                ? 30
                : 0;

    const losingNote = `losing digits: increasing ${list(losing.increasing)}, under 10% ${list(losing.starved)}`;
    const winningNote = `winning digits: increasing ${list(winning.increasing)}${
        winning.catchingUp.length ? `, low and catching up ${list(winning.catchingUp)}` : ''
    }`;
    const lead =
        verdict === 'LOSING_LOADED'
            ? 'winning side is dull while the losing side is waking up'
            : verdict === 'CONTESTED'
              ? 'both sides are moving'
              : verdict === 'FLAT'
                ? 'losing side is clean but nothing on the winning side is catching up'
                : 'low winning digits are catching up and the losing side is clean';

    return {
        verdict,
        winning,
        losing,
        dull,
        heating,
        veto: verdict === 'LOSING_LOADED',
        pass: verdict === 'WINNING_CATCH_UP',
        score,
        detail: `${lead}; ${winningNote}; ${losingNote}`,
    };
}
