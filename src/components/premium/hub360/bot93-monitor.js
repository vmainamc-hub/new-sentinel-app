import { derivBus } from '@/external/tick-bus/tick-bus';
import { createBot93Monitor } from './bot93-monitor-core';

const MIN_SCORE_KEY = 'apex-bot93-gate-min-score';

const readStorage = () => {
    try {
        return typeof window !== 'undefined' ? window.localStorage : null;
    } catch {
        return null;
    }
};

const storage = readStorage();
const savedMin = (() => {
    try {
        const raw = storage?.getItem(MIN_SCORE_KEY);
        const n = Number(raw);
        return raw !== null && raw !== undefined && raw !== '' && Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 70;
    } catch {
        return 70;
    }
})();

/** One monitor for the whole app: started by Bot93Bridge, read by the Bot 93 Gate screen. */
export const bot93Monitor = createBot93Monitor({ bus: derivBus, storage, options: { minScorePct: savedMin }, evalMs: 1000 });

export const saveMinScore = value => {
    try {
        storage?.setItem(MIN_SCORE_KEY, String(value));
    } catch {
        // not saved; the setting still applies for this visit
    }
    bot93Monitor.setMinScore(value);
};
