/**
 * Oracle Auto mode: the rules around a run. It does not scan or pick markets; Oracle's engine does that unchanged.
 * One cycle = one automatic run on one signal. Only real trades count.
 */
export const AUTO_MIN_STRENGTH = 44; // Auto only trades a signal of this strength (%) or more
export const AUTO_RESCAN_MS = 3000; // pause before Auto goes back to scouting

export type AutoCycle = { net: number; hadLoss: boolean };
export type AutoEnd = 'target' | 'recovered' | 'stop-loss';
export type AutoLimits = { target: number | null; stopLoss: number | null; recoveryProfit: number };

export const freshCycle = (): AutoCycle => ({ net: 0, hadLoss: false });

export const addTrade = (cycle: AutoCycle, profit: number): AutoCycle => ({
    net: Math.round((cycle.net + profit) * 100) / 100,
    hadLoss: cycle.hadLoss || profit <= 0,
});

export const qualifies = (strength: unknown): boolean => Number(strength) >= AUTO_MIN_STRENGTH;

/** Why this cycle is over, or null to keep trading. After a loss, recovery plus the extra is enough. */
export const cycleEnd = (cycle: AutoCycle, limits: AutoLimits): AutoEnd | null => {
    if (limits.stopLoss !== null && cycle.net <= -limits.stopLoss) return 'stop-loss';
    if (limits.target !== null && cycle.net >= limits.target) return 'target';
    if (cycle.hadLoss && cycle.net > 0 && cycle.net >= limits.recoveryProfit) return 'recovered';
    return null;
};
