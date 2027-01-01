// The settings written into a signal bot when it is loaded. They do not touch how signals are found.
import { MIN_STAKE } from './one-shot';

export type Recovery = 'split' | 'multiply' | 'off';

export type BotSettings = {
    stake: number;
    takeProfit: number;
    stopLoss: number;
    recovery: Recovery;
    splitParts: number;
    multiplier: number;
};

/** What the inputs hold, as typed. */
export type BotForm = Record<Exclude<keyof BotSettings, 'recovery'>, string> & { recovery: Recovery };

export const DEFAULT_FORM: BotForm = {
    stake: '0.35',
    takeProfit: '5',
    stopLoss: '10',
    recovery: 'split',
    splitParts: '3',
    multiplier: '2',
};

/** The payout the bots assume when they size a split recovery stake. */
const PAYOUT = 0.58;
const KEY = 'signals.bot';

export function parseSettings(form: BotForm): { settings: BotSettings | null; error: string } {
    const s: BotSettings = {
        stake: Number(form.stake),
        takeProfit: Number(form.takeProfit),
        stopLoss: Number(form.stopLoss),
        recovery: form.recovery,
        splitParts: Number(form.splitParts),
        multiplier: Number(form.multiplier),
    };
    let error = '';
    if (!(s.stake >= MIN_STAKE)) error = `Stake must be at least ${MIN_STAKE}.`;
    else if (!(s.takeProfit > 0)) error = 'Take profit must be more than 0.';
    else if (!(s.stopLoss >= s.stake)) error = 'Stop loss must be at least as large as the stake.';
    else if (s.recovery === 'split' && !(Number.isInteger(s.splitParts) && s.splitParts >= 1))
        error = 'Recovery wins must be a whole number, 1 or more.';
    else if (s.recovery === 'multiply' && !(s.multiplier > 1)) error = 'Multiplier must be more than 1.';
    // A hidden field left half typed must not reach the bot.
    if (s.recovery !== 'split') s.splitParts = Number(DEFAULT_FORM.splitParts);
    if (s.recovery !== 'multiply') s.multiplier = Number(DEFAULT_FORM.multiplier);
    return { settings: error ? null : s, error };
}

/** How many straight losses the bot takes before its stop loss ends the run. Mirrors the bot's stake rules. */
export function lossesBeforeStop(s: BotSettings): number {
    let stake = s.stake;
    let lost = 0;
    let losses = 0;
    do {
        lost += stake;
        losses += 1;
        if (s.recovery === 'multiply') stake = Math.round(stake * s.multiplier * 100) / 100;
        if (s.recovery === 'split') stake = Math.ceil((lost / (s.splitParts * PAYOUT)) * 100 - 1e-9) / 100;
        stake = Math.max(stake, s.stake);
    } while (losses < 999 && lost + stake <= s.stopLoss + 1e-9);
    return losses;
}

export function readForm(): BotForm {
    try {
        const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null');
        const stake = window.localStorage.getItem('signals.stake');
        return { ...DEFAULT_FORM, ...(stake ? { stake } : {}), ...saved };
    } catch {
        return DEFAULT_FORM;
    }
}

export function saveForm(form: BotForm) {
    try {
        window.localStorage.setItem(KEY, JSON.stringify(form));
    } catch {
        /* remembering settings is optional */
    }
}
