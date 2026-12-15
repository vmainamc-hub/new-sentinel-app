/**
 * Helpers for the Bot 93 Gate's "real trading" mirror: every shadow contract the Gate opens is also bought for real
 * (same market, same Under barrier, 1 tick) on whichever Deriv account the app is logged into (demo or real).
 *
 * Kept free of React and of the Deriv service so the bookkeeping can be tested on its own.
 */

/** A stake the API can take: a finite number above zero, two decimals. Anything else is rejected (null). */
export const readMoney = value => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return null;
    return Math.round(number * 100) / 100;
};

/** Optional limit: empty / zero / invalid means "no limit" (null). */
export const readLimit = value => {
    if (value === '' || value === null || value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
};

/** The purchase that mirrors one shadow entry: Under <barrier>, one tick, on the entry's own market. */
export const buildBuyParameters = (entry, stake, currency) => ({
    amount: stake,
    basis: 'stake',
    contract_type: 'DIGITUNDER',
    currency: currency || 'USD',
    underlying_symbol: entry.symbol,
    duration: 1,
    duration_unit: 't',
    barrier: String(entry.barrier),
});

/** True once Deriv reports the contract finished (sold / expired / won / lost with a final profit). */
export const isContractSettled = contract => {
    if (!contract) return false;
    const status = String(contract.status || '').toLowerCase();
    const hasProfit = contract.profit !== undefined && contract.profit !== null && contract.profit !== '';
    if (['won', 'lost', 'sold', 'cancelled', 'canceled'].includes(status)) return true;
    if (contract.is_sold === 1 || contract.is_sold === true || contract.is_sold === '1') return true;
    const expired = contract.is_expired === 1 || contract.is_expired === true || contract.is_expired === '1';
    return Boolean(expired && hasProfit);
};

/** Win / loss, profit and the exit tick time (ms) of a settled contract. */
export const settleReal = contract => {
    const profit = Number(contract?.profit ?? 0);
    const status = String(contract?.status || '').toLowerCase();
    const won = status === 'won' || (status !== 'lost' && profit > 0);
    const exitSeconds = Number(contract?.exit_tick_time ?? contract?.exit_spot_time ?? 0);
    return { won, profit: Number.isFinite(profit) ? profit : 0, exitMs: exitSeconds > 0 ? exitSeconds * 1000 : null };
};

/** 'take-profit' / 'stop-loss' once the real session profit crosses a limit, otherwise null. */
export const limitReached = (totalProfit, takeProfit, stopLoss) => {
    if (takeProfit !== null && totalProfit >= takeProfit) return 'take-profit';
    if (stopLoss !== null && totalProfit <= -stopLoss) return 'stop-loss';
    return null;
};

/** Two exit ticks are the same tick when their times agree (ticks are at least one second apart). */
const SAME_TICK_MS = 500;

/**
 * Real results of the session, paired with the shadow result of the same entry. A real contract can settle before
 * or after its shadow twin, so both sides are stored by key and compared as soon as both are known.
 */
export const createRealLedger = () => {
    const real = new Map();
    const shadow = new Map();

    const summary = () => {
        let wins = 0;
        let losses = 0;
        let profit = 0;
        let compared = 0;
        let sameResult = 0;
        let differentTick = 0;
        real.forEach((result, key) => {
            if (result.won) wins += 1;
            else losses += 1;
            profit += result.profit;
            const twin = shadow.get(key);
            if (!twin) return;
            compared += 1;
            if (twin.won === result.won) sameResult += 1;
            if (twin.exitMs !== null && result.exitMs !== null && Math.abs(twin.exitMs - result.exitMs) > SAME_TICK_MS) {
                differentTick += 1;
            }
        });
        return {
            runs: real.size,
            wins,
            losses,
            profit: Math.round(profit * 100) / 100,
            compared,
            sameResult,
            differentResult: compared - sameResult,
            differentTick,
        };
    };

    return {
        recordReal: (key, result) => { real.set(key, result); },
        recordShadow: (key, result) => { shadow.set(key, result); },
        summary,
    };
};

export const MARTINGALE_DEFAULTS = Object.freeze({
    parts: 3,
    capMult: 15,
    maxLossLevel: 6,
    recStopMult: 50,
    cooldownAfter: 3,
    cooldownTicks: 30,
    ratioNormal: 0.35,
    ratioRec: 0.58,
});

const round2 = value => Math.round(value * 100) / 100;

/**
 * Bot 93's split martingale, step for step (its After purchase block). A loss puts the bot in recovery (Under 6); the
 * accumulated loss is then won back in `parts` wins: stake = base + loss / parts left / payout ratio, never below the
 * base stake or above base x cap. Recovered (loss back to 0) returns to the base stake and Under 7.
 * Payout ratios are learned from the last win in each state (profit / stake), starting at 0.35 (normal) and 0.58 (recovery).
 */
export const createSplitMartingale = (baseStake, options = {}) => {
    const cfg = { ...MARTINGALE_DEFAULTS, ...options };
    const maxStake = baseStake * cfg.capMult;
    const state = {
        stake: baseStake,
        accLoss: 0,
        lossLevel: 0,
        winsInRec: 0,
        inRecovery: false,
        consecLosses: 0,
        ratioNormal: cfg.ratioNormal,
        ratioRec: cfg.ratioRec,
    };

    const resetToBase = () => {
        state.accLoss = 0;
        state.lossLevel = 0;
        state.winsInRec = 0;
        state.stake = baseStake;
    };

    const snapshot = () => ({
        stake: state.stake,
        accLoss: round2(state.accLoss),
        lossLevel: state.lossLevel,
        winsInRec: state.winsInRec,
        inRecovery: state.inRecovery,
        parts: cfg.parts,
    });

    /** Feed one settled real contract. Returns what happened so the caller can stop, pause or switch barrier. */
    const onResult = ({ won, profit, stake }) => {
        const gain = Number(profit) || 0;
        let reset = null;
        let cooldown = false;

        if (won) {
            if (stake > 0 && gain > 0) {
                if (state.inRecovery) state.ratioRec = gain / stake;
                else state.ratioNormal = gain / stake;
            }
            state.accLoss = Math.max(0, state.accLoss - gain);
            state.winsInRec += 1;
            state.lossLevel = 0;
            state.consecLosses = 0;
        } else {
            state.accLoss -= gain;
            state.lossLevel += 1;
            state.winsInRec = 0;
            state.inRecovery = true;
            state.consecLosses += 1;
            if (state.consecLosses >= cfg.cooldownAfter) {
                cooldown = true;
                state.consecLosses = 0;
            }
        }

        if (state.accLoss <= 0) {
            resetToBase();
            state.inRecovery = false;
            reset = 'recovered';
        } else if (state.lossLevel > cfg.maxLossLevel) {
            // Bot 93 keeps its recovery state here: only the loss and the stake are reset.
            resetToBase();
            reset = 'max-level';
        } else {
            const parts = Math.max(1, cfg.parts - state.winsInRec);
            const ratio = state.inRecovery ? state.ratioRec : state.ratioNormal;
            state.stake = round2(baseStake + state.accLoss / parts / ratio);
            if (state.stake < baseStake) state.stake = baseStake;
            if (state.stake > maxStake) state.stake = maxStake;
        }

        const stop = state.accLoss >= baseStake * cfg.recStopMult ? 'recovery-stop' : null;
        return { reset, cooldown, stop };
    };

    return { onResult, snapshot, get stake() { return state.stake; }, get inRecovery() { return state.inRecovery; } };
};
