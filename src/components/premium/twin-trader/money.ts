// TWIN TRADER money rules: settings, stake sizing, split / normal martingale and stop conditions. Pure.
import { type Quality, type RiseFallStyle, TWIN_CONTRACTS, type TwinId } from './engine';

export type TwinSettings = {
    /** 'recent' buys on the latest win percentage; 'engines' asks the app's engines. */
    rule: 'recent' | 'engines';
    recentTicks: number;
    recentMargin: number;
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
    /** Extra bar for any trade placed while a loss is being recovered. */
    recoveryMinScore: number;
    /** Lowest recent win percentage a recovery trade may have. 0 = off. */
    recoveryMinRate: number;
    /** End the run after this many losses in a row. 0 = off. */
    maxLossStreak: number;
    /** The contract traded least goes first, and is waited for before another takes its turn. */
    fairTurns: boolean;
};

export const DEFAULTS: TwinSettings = {
    contracts: TWIN_CONTRACTS.map(c => c.id),
    switching: 'order',
    rule: 'recent',
    recentTicks: 100,
    recentMargin: 3,
    analyse: 'everyRun',
    runsPerSignal: 3,
    switchWhileRecovering: true,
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
    recoveryMinScore: 70,
    recoveryMinRate: 0,
    maxLossStreak: 4,
    fairTurns: true,
};

export const MIN_STAKE = 0.35;
/** Profit per unit staked assumed until a real purchase shows the market's payout. */
export const DEFAULT_RATIO = 0.95;
/** Over 3 and Under 6 win more often, so they pay less. */
export const defaultRatio = (id?: TwinId) => (id === 'OVER3' || id === 'UNDER6' ? 0.6 : DEFAULT_RATIO);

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
        rule: pick(r.rule, ['recent', 'engines'], 'recent'),
        recentTicks: Math.round(num(r.recentTicks, DEFAULTS.recentTicks, 20, 1000)),
        recentMargin: num(r.recentMargin, DEFAULTS.recentMargin, 0, 30),
        analyse: pick(r.analyse, ['everyN', 'everyRun'], 'everyRun'),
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
        fairTurns: !!r.fairTurns,
        recoveryMinScore: num(r.recoveryMinScore, DEFAULTS.recoveryMinScore, 0, 100),
        recoveryMinRate: num(r.recoveryMinRate, DEFAULTS.recoveryMinRate, 0, 100),
        maxLossStreak: Math.round(num(r.maxLossStreak, DEFAULTS.maxLossStreak, 0, 100)),
    };
}

export type Session = {
    runs: number;
    wins: number;
    losses: number;
    /** Losses in a row, reset by a win. */
    lossStreak: number;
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
    lossStreak: 0,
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
        lossStreak: won ? 0 : session.lossStreak + 1,
        profit: cents(session.profit + profit),
        toRecover,
        slicesLeft,
        compoundStake: s.compound && won && session.toRecover === 0 ? cents(stake + profit) : 0,
    };
}

/**
 * The stop loss a run really uses. With a known balance it is never more than that balance, and a stop loss that is off
 * or larger than the balance is `capped`. An unknown balance (null or 0) leaves the setting as it is.
 */
export function effectiveStopLoss(s: TwinSettings, balance: number | null): { limit: number; capped: boolean } {
    if (balance === null || !(balance > 0)) return { limit: s.stopLoss, capped: false };
    const capped = s.stopLoss === 0 || s.stopLoss > balance;
    return { limit: capped ? balance : s.stopLoss, capped };
}

/** Why the session must end before placing `stake`, or null to carry on. `balance` is the balance when the run began. */
export function stopReason(
    session: Session,
    stake: number,
    s: TwinSettings,
    balance: number | null = null
): string | null {
    const { limit, capped } = effectiveStopLoss(s, balance);
    const name = capped ? 'balance limit' : 'stop loss';
    if (s.takeProfit > 0 && session.profit >= s.takeProfit)
        return `Take profit reached (${session.profit.toFixed(2)}).`;
    if (limit > 0 && session.profit <= -limit)
        return `${capped ? 'Balance limit' : 'Stop loss'} reached (${session.profit.toFixed(2)}).`;
    if (s.maxLossStreak > 0 && session.lossStreak >= s.maxLossStreak)
        return `Stopped after ${session.lossStreak} losses in a row.`;
    if (s.maxRuns > 0 && session.runs >= s.maxRuns) return `Max runs reached (${session.runs}).`;
    // A capped limit is always checked before buying: the account cannot cover a stake beyond it.
    if ((capped || s.stopBeforeStopLoss) && limit > 0 && cents(stake - session.profit) > limit) {
        return `Stopped before a ${stake.toFixed(2)} stake could pass the ${name}.`;
    }
    return null;
}
