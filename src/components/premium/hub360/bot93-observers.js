// Six independent one-tick contract observers (Under 6/7/8, Over 1/2/3).
//
// A one-tick contract needs TWO ticks: an entry tick and the next tick, which settles it. The next tick after a
// settlement is a fresh entry, so ticks are never reused and contracts never overlap. Each observer keeps its own
// entry/exit state: a result in one observer never changes another.

export const OBSERVER_DEFS = Object.freeze([
    { id: 'under6', side: 'under', barrier: 6, label: 'Under 6', payout: 0.58 },
    { id: 'under7', side: 'under', barrier: 7, label: 'Under 7', payout: 0.35 },
    { id: 'under8', side: 'under', barrier: 8, label: 'Under 8', payout: 0.19 },
    { id: 'over1', side: 'over', barrier: 1, label: 'Over 1', payout: 0.19 },
    { id: 'over2', side: 'over', barrier: 2, label: 'Over 2', payout: 0.35 },
    { id: 'over3', side: 'over', barrier: 3, label: 'Over 3', payout: 0.58 },
]);

export const RECENT_LIMIT = 100;

/** Under N wins when the exit digit is strictly below N. Over N wins when it is strictly above N. */
export const digitWins = (def, digit) => (def.side === 'under' ? digit < def.barrier : digit > def.barrier);

/** Win probability of a fair last digit for this contract. */
export const baselineRate = def => (def.side === 'under' ? def.barrier / 10 : (9 - def.barrier) / 10);

export const createObserver = def => ({
    id: def.id,
    pending: null, // entry digit waiting for its exit tick
    trades: 0,
    wins: 0,
    losses: 0,
    streak: 0, // + current wins in a row, - current losses in a row
    longestWin: 0,
    longestLoss: 0,
    recent: [], // 1 = win, 0 = loss, newest last
    last: null,
});

/** Feeds one tick digit. Returns the completed trade, or null when this tick only became an entry. */
export const feedObserver = (observer, def, digit) => {
    if (!Number.isInteger(digit) || digit < 0 || digit > 9) return null;
    if (observer.pending === null) {
        observer.pending = { entryDigit: digit };
        return null;
    }
    const won = digitWins(def, digit);
    const trade = { entryDigit: observer.pending.entryDigit, exitDigit: digit, won };
    observer.pending = null;
    observer.trades += 1;
    if (won) {
        observer.wins += 1;
        observer.streak = observer.streak > 0 ? observer.streak + 1 : 1;
        observer.longestWin = Math.max(observer.longestWin, observer.streak);
    } else {
        observer.losses += 1;
        observer.streak = observer.streak < 0 ? observer.streak - 1 : -1;
        observer.longestLoss = Math.max(observer.longestLoss, -observer.streak);
    }
    observer.recent.push(won ? 1 : 0);
    if (observer.recent.length > RECENT_LIMIT) observer.recent.shift();
    observer.last = trade;
    return trade;
};

/** A stream gap means the entry tick can no longer be paired with the very next tick, so it is dropped. */
export const dropPending = observer => {
    observer.pending = null;
};

export const wilson = (wins, total, z = 1.96) => {
    if (!total) return null;
    const p = wins / total;
    const z2 = z * z;
    const denom = 1 + z2 / total;
    const centre = (p + z2 / (2 * total)) / denom;
    const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
    return { lower: Math.max(0, centre - margin) * 100, upper: Math.min(1, centre + margin) * 100 };
};

/** Read-only numbers for the screen. Payout is an ASSUMED ratio (profit per 1 staked on a win), not a live quote. */
export const observerStats = (observer, def) => {
    const recentWins = observer.recent.reduce((sum, value) => sum + value, 0);
    const recentTrades = observer.recent.length;
    const rate = observer.trades ? (observer.wins / observer.trades) * 100 : null;
    const recentRate = recentTrades ? (recentWins / recentTrades) * 100 : null;
    const breakEven = (1 / (1 + def.payout)) * 100;
    const ev = rate === null ? null : (rate / 100) * def.payout - (1 - rate / 100);
    return {
        id: def.id,
        label: def.label,
        trades: observer.trades,
        wins: observer.wins,
        losses: observer.losses,
        winRate: rate,
        lossRate: rate === null ? null : 100 - rate,
        recentTrades,
        recentRate,
        streak: observer.streak,
        longestWin: observer.longestWin,
        longestLoss: observer.longestLoss,
        pending: observer.pending ? observer.pending.entryDigit : null,
        last: observer.last,
        baseline: baselineRate(def) * 100,
        breakEven,
        payout: def.payout,
        evPerStake: ev,
        interval: wilson(observer.wins, observer.trades),
    };
};

export const serializeObserver = observer => ({
    trades: observer.trades,
    wins: observer.wins,
    losses: observer.losses,
    streak: observer.streak,
    longestWin: observer.longestWin,
    longestLoss: observer.longestLoss,
    recent: observer.recent.slice(-RECENT_LIMIT),
    last: observer.last,
});

/** A saved observer never restores its pending entry: the ticks between sessions were not watched. */
export const restoreObserver = (def, saved) => {
    const observer = createObserver(def);
    if (!saved || typeof saved !== 'object') return observer;
    const whole = value => (Number.isInteger(value) && value >= 0 ? value : 0);
    observer.trades = whole(saved.trades);
    observer.wins = Math.min(whole(saved.wins), observer.trades);
    observer.losses = observer.trades - observer.wins;
    observer.streak = Number.isInteger(saved.streak) ? saved.streak : 0;
    observer.longestWin = whole(saved.longestWin);
    observer.longestLoss = whole(saved.longestLoss);
    observer.recent = Array.isArray(saved.recent) ? saved.recent.filter(v => v === 0 || v === 1).slice(-RECENT_LIMIT) : [];
    observer.last = saved.last && typeof saved.last === 'object' ? saved.last : null;
    return observer;
};
