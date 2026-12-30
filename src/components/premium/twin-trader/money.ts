// TWIN TRADER money rules: settings, stake sizing, split / normal martingale and stop conditions. Pure.
import { type Quality, type RiseFallStyle, TWIN_CONTRACTS, type TwinId } from './engine';

export type TwinSettings = {
    contracts: TwinId[];
    switching: 'random' | 'order';
    analyse: 'everyN' | 'everyRun';
    runsPerSignal: number;
    switchWhileRecovering: boolean;
    martingale: 'split' | 'normal';
    recoveryRuns: number;
    stake: number;
    /** 0 = off for each of these. */
    maxRuns: number;
    takeProfit: number;
    stopLoss: number;
    maxStake: number;
    stopBeforeStopLoss: boolean;
    compound: boolean;
    quality: Quality;
    riseFallStyle: RiseFallStyle;
    waitForEntry: boolean;
};

export const DEFAULTS: TwinSettings = {
    contracts: TWIN_CONTRACTS.map(c => c.id),
    switching: 'order',
    analyse: 'everyN',
    runsPerSignal: 3,
    switchWhileRecovering: false,
    martingale: 'split',
    recoveryRuns: 3,
    stake: 0.5,
    maxRuns: 100,
    takeProfit: 5,
    stopLoss: 10,
    maxStake: 0,
    stopBeforeStopLoss: true,
    compound: false,
    quality: 'balanced',
    riseFallStyle: 'trend',
    waitForEntry: false,
};

export const MIN_STAKE = 0.35;
/** Profit per unit staked assumed until a real purchase shows the market's payout. */
export const DEFAULT_RATIO = 0.95;

const cents = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};
const pick = <T extends string>(v: unknown, options: readonly T[], fallback: T): T =>
    options.includes(v as T) ? (v as T) : fallback;

export function normalizeSettings(raw: Partial<TwinSettings> | null | undefined): TwinSettings {
    const r = { ...DEFAULTS, ...(raw ?? {}) };
    const known = TWIN_CONTRACTS.map(c => c.id);
    return {
        contracts: Array.isArray(r.contracts) ? known.filter(id => r.contracts.includes(id)) : [...known],
        switching: pick(r.switching, ['random', 'order'], 'order'),
        analyse: pick(r.analyse, ['everyN', 'everyRun'], 'everyN'),
        runsPerSignal: Math.round(num(r.runsPerSignal, 3, 1, 100)),
        switchWhileRecovering: !!r.switchWhileRecovering,
        martingale: pick(r.martingale, ['split', 'normal'], 'split'),
        recoveryRuns: Math.round(num(r.recoveryRuns, 3, 1, 10)),
        stake: cents(num(r.stake, DEFAULTS.stake, MIN_STAKE, 50000)),
        maxRuns: Math.round(num(r.maxRuns, 100, 0, 100000)),
        takeProfit: num(r.takeProfit, 5, 0, 1e7),
        stopLoss: num(r.stopLoss, 10, 0, 1e7),
        maxStake: num(r.maxStake, 0, 0, 1e7),
        stopBeforeStopLoss: !!r.stopBeforeStopLoss,
        compound: !!r.compound,
        quality: pick(r.quality, ['strong', 'balanced'], 'balanced'),
        riseFallStyle: pick(r.riseFallStyle, ['trend', 'reversal'], 'trend'),
        waitForEntry: !!r.waitForEntry,
    };
}

export type Session = {
    runs: number;
    wins: number;
    losses: number;
    profit: number;
    toRecover: number;
    /** Split martingale: wins still needed to clear the loss. */
    slicesLeft: number;
    /** Compound on win: the stake carried into the next trade, 0 = base. */
    compoundStake: number;
};

export const freshSession = (s: TwinSettings): Session => ({
    runs: 0,
    wins: 0,
    losses: 0,
    profit: 0,
    toRecover: 0,
    slicesLeft: s.recoveryRuns,
    compoundStake: 0,
});

export function nextStake(session: Session, s: TwinSettings, ratio = DEFAULT_RATIO): number {
    let stake = s.stake;
    if (session.toRecover > 0) {
        const share =
            s.martingale === 'split' ? session.toRecover / Math.max(1, session.slicesLeft) : session.toRecover;
        stake = Math.max(s.stake, share / (ratio > 0 ? ratio : DEFAULT_RATIO));
    } else if (s.compound && session.compoundStake > 0) {
        stake = session.compoundStake;
    }
    if (s.maxStake > 0) stake = Math.min(stake, Math.max(s.maxStake, MIN_STAKE));
    // Round up to the cent so a recovery stake never falls short by rounding.
    return Math.ceil(stake * 100 - 1e-6) / 100;
}

export function applyResult(session: Session, stake: number, profit: number, s: TwinSettings): Session {
    const won = profit > 0;
    const toRecover = cents(Math.max(0, session.toRecover - profit));
    let slicesLeft = s.recoveryRuns;
    if (toRecover > 0 && won) slicesLeft = Math.max(1, session.slicesLeft - 1);
    return {
        runs: session.runs + 1,
        wins: session.wins + (won ? 1 : 0),
        losses: session.losses + (won ? 0 : 1),
        profit: cents(session.profit + profit),
        toRecover,
        slicesLeft,
        compoundStake: s.compound && won && session.toRecover === 0 ? cents(stake + profit) : 0,
    };
}

/** Why the session must end before placing `stake`, or null to carry on. */
export function stopReason(session: Session, stake: number, s: TwinSettings): string | null {
    if (s.takeProfit > 0 && session.profit >= s.takeProfit)
        return `Take profit reached (${session.profit.toFixed(2)}).`;
    if (s.stopLoss > 0 && session.profit <= -s.stopLoss) return `Stop loss reached (${session.profit.toFixed(2)}).`;
    if (s.maxRuns > 0 && session.runs >= s.maxRuns) return `Max runs reached (${session.runs}).`;
    if (s.stopBeforeStopLoss && s.stopLoss > 0 && cents(stake - session.profit) > s.stopLoss) {
        return `Stopped before a ${stake.toFixed(2)} stake could pass the stop loss.`;
    }
    return null;
}
