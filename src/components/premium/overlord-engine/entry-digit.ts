// OVERLORD: the entry digit of a signal, and the gate that makes Run wait for it.
//
// Overlord's scan says WHERE to trade (market, side, barrier). This file adds WHEN: every digit signal comes with an entry digit,
// and Run does not send a trade until that digit prints on the live feed. The digit is worked out by the Entry Digit Lab that Apex
// Intel already uses (ai-intel/entry-lab.ts, used as it is, nothing in it changes for Apex Intel). The lab replays the market's
// history through ten candidate rules, "enter right after digit e prints", and keeps scoring them on every live tick, newest data
// weighed most. Overlord only widens which contracts it reads: any Over barrier 0-8, any Under barrier 1-9, Even and Odd.
//
// Three small parts:
//   overlordSpec        the contract as the lab needs it (winning digits, fair rate).
//   OverlordEntryLab    the lab with Overlord's contracts: load history, feed live ticks, ask for the entry digit.
//   entryGate           pure: given the entry digit and the digit that just printed, trade now or keep waiting.
//
// Honest limit: Deriv's synthetic digits are random. The best of ten digits always looks good in the past, so this is a timing
// rule, not an edge: it picks WHEN to enter from what the market is doing now, and it cannot make a contract more likely to win.
// Strict mode stands aside when no digit holds up on the newest data; otherwise the best digit is used and labelled for what it is.
import { EntryDigitLab, type DigitRead, type DigitState, type LabParams, type LabSpec, type LabView, type SpecResolver } from '../ai-intel/entry-lab';

export type { DigitRead, DigitState, LabView };

export type EntrySide = 'OVER' | 'UNDER' | 'EVEN' | 'ODD';
export const isEntrySide = (side: unknown): side is EntrySide => side === 'OVER' || side === 'UNDER' || side === 'EVEN' || side === 'ODD';

const DIGITS = Array.from({ length: 10 }, (_, d) => d);

/**
 * Oracle's entry rule: an Over signal enters on an EVEN digit, an Under signal on an ODD digit, whatever the lab would otherwise
 * prefer. Even / Odd contracts have no such rule.
 */
export const parityEntryDigits = (side: string): readonly number[] | undefined =>
    side === 'OVER' ? DIGITS.filter(d => d % 2 === 0) : side === 'UNDER' ? DIGITS.filter(d => d % 2 === 1) : undefined;

/** The contract the way the lab reads it. Undefined for a contract that has no digit entry (a barrier Deriv does not sell, Rise / Fall, ...). */
export const overlordSpec = (side: string, barrier: number, parityEntry = false): LabSpec | undefined => {
    const spec = baseSpec(side, barrier);
    if (!spec || !parityEntry) return spec;
    const entryDigits = parityEntryDigits(side);
    return entryDigits ? { ...spec, entryDigits } : spec;
};

const baseSpec = (side: string, barrier: number): LabSpec | undefined => {
    if (side === 'EVEN' || side === 'ODD') {
        const winners = DIGITS.filter(d => (side === 'EVEN' ? d % 2 === 0 : d % 2 === 1));
        return { label: side === 'EVEN' ? 'Even' : 'Odd', winners, fair: 0.5 };
    }
    if (!Number.isInteger(barrier)) return undefined;
    if (side === 'OVER' && barrier >= 0 && barrier <= 8) {
        const winners = DIGITS.filter(d => d > barrier);
        return { label: `Over ${barrier}`, winners, fair: winners.length / 10 };
    }
    if (side === 'UNDER' && barrier >= 1 && barrier <= 9) {
        const winners = DIGITS.filter(d => d < barrier);
        return { label: `Under ${barrier}`, winners, fair: winners.length / 10 };
    }
    return undefined;
};

const resolverFor =
    (parityEntry: boolean): SpecResolver =>
    c =>
        overlordSpec(c.side, c.param, parityEntry);

/** True when `digits` is a usable history: only whole digits 0-9. */
const cleanDigits = (digits: readonly number[]): boolean => digits.length > 0 && digits.every(d => Number.isInteger(d) && d >= 0 && d <= 9);

export type EntryStrength = 'confirmed' | 'leading' | 'weak';

export type OverlordEntry = {
    digit: number;
    state: DigitState;
    /** confirmed: beats luck even for the best of ten digits. leading: ahead of fair on recent entries and the newest ones agree. weak: neither. */
    strength: EntryStrength;
    /** The digit holds up on the newest data (confirmed or leading). */
    holdsUp: boolean;
    /** Run may trade on it: it holds up, or Strict is off (then the best digit is used and labelled). */
    usable: boolean;
    /** Plain words: how the contract did when entered right after this digit, on the newest data. */
    note: string;
    /** The contract the digit is for ("Over 4", "Even"). */
    label: string;
};

export class OverlordEntryLab {
    private readonly lab: EntryDigitLab;
    private readonly parityEntry: boolean;

    /** `parityEntry` (Oracle): Over signals enter on even digits only, Under signals on odd digits only. */
    constructor(params: Partial<LabParams> = {}, options: { parityEntry?: boolean } = {}) {
        this.parityEntry = options.parityEntry === true;
        this.lab = new EntryDigitLab(params, resolverFor(this.parityEntry));
    }

    get minTicks(): number {
        return this.lab.params.minTicks;
    }

    has(market: string): boolean {
        return this.lab.has(market);
    }

    /** Replace a market's history and replay it. False (and nothing changes) when the history is too short or not made of digits. */
    load(market: string, digits: readonly number[]): boolean {
        if (!cleanDigits(digits) || digits.length < this.lab.params.minTicks) return false;
        this.lab.load(market, digits);
        return true;
    }

    /** One live tick of a market already loaded. Never throws: the lab is an extra look and must not disturb the feed. */
    observe(market: string, digit: number): void {
        try {
            if (this.lab.has(market)) this.lab.observe(market, digit);
        } catch {
            /* ignored */
        }
    }

    /**
     * The entry digit of a contract on a market on the newest tick, or null when the market is not loaded, has too little history, or
     * the contract has no digit entry. With `strict`, a digit that does not hold up is returned but not `usable`.
     */
    entry(market: string, side: string, barrier: number, duration: number, strict: boolean): OverlordEntry | null {
        try {
            const spec = overlordSpec(side, barrier, this.parityEntry);
            const c = spec ? this.lab.choose(market, { side, param: barrier }, duration) : null;
            if (!spec || !c) return null;
            return {
                digit: c.digit,
                state: c.state,
                strength: c.state === 'confirmed' ? 'confirmed' : c.state === 'leading' ? 'leading' : 'weak',
                holdsUp: c.tradable,
                usable: c.tradable || !strict,
                note: c.note,
                label: spec.label,
            };
        } catch {
            return null; // a digit that cannot be worked out is no digit, never a guess
        }
    }

    /** All ten digits of the contract (for the page). */
    view(market: string, side: string, barrier: number, duration: number): LabView | null {
        try {
            return overlordSpec(side, barrier, this.parityEntry) ? this.lab.view(market, { side, param: barrier }, duration) : null;
        } catch {
            return null;
        }
    }

    /** A trade entered on `digit` settled. Returns a log line when the lab benched the digit for losing, else null. */
    record(market: string, side: string, barrier: number, duration: number, digit: number, won: boolean): string | null {
        try {
            return overlordSpec(side, barrier, this.parityEntry) ? this.lab.record(market, { side, param: barrier }, duration, digit, won) : null;
        } catch {
            return null;
        }
    }

    reset(): void {
        this.lab.reset();
    }
}

export type GateReason = 'no-entry' | 'not-usable' | 'no-tick' | 'waiting' | 'hit' | 'building' | 'broken';
export type GateDecision = { fire: boolean; reason: GateReason };

/**
 * Run's wait. Called on every live tick while a trade is due. Trade only when there is an entry digit that may be used and the
 * digit that just printed is that digit. Everything else waits: no digit yet, a digit that does not hold up in Strict mode, no
 * readable tick, or a different digit.
 */
export const entryGate = (entry: OverlordEntry | null, tickDigit: number | null): GateDecision => {
    if (!entry) return { fire: false, reason: 'no-entry' };
    if (!entry.usable) return { fire: false, reason: 'not-usable' };
    if (tickDigit === null || !Number.isInteger(tickDigit)) return { fire: false, reason: 'no-tick' };
    return tickDigit === entry.digit ? { fire: true, reason: 'hit' } : { fire: false, reason: 'waiting' };
};

export type EntryPhase = 'signal' | 'waiting' | 'entered' | 'idle';

const STRENGTH_WORDS: Record<EntryStrength, string> = { confirmed: 'confirmed', leading: 'leading', weak: 'weak: a timing choice, not an edge' };

/** One plain line for the page and the log. */
export const entryHeadline = (phase: EntryPhase, entry: OverlordEntry | null, label: string, minTicks: number): string => {
    if (!entry) return `No entry digit yet for ${label}: it needs ${minTicks}+ ticks of history on this market.`;
    const d = entry.digit;
    if (phase === 'entered') return `A ${d} printed: ${label} sent.`;
    if (!entry.usable) return `No digit holds up for ${label} right now (best: ${d}, ${STRENGTH_WORDS[entry.strength]}). Strict is on, so it stands aside until one does.`;
    if (phase === 'waiting') return `Waiting for a ${d} on the live feed to trade ${label} (${STRENGTH_WORDS[entry.strength]}).`;
    if (phase === 'signal') return `Entry digit ${d} (${STRENGTH_WORDS[entry.strength]}) for ${label}. Run waits for a ${d} on the live feed before each trade.`;
    return `Entry digit ${d} (${STRENGTH_WORDS[entry.strength]}) for ${label}.`;
};


// ---- Oracle's pattern entry ------------------------------------------------------------------------------------------------------
// For an Under signal Run waits for AT LEAST 3 digits in a row between 5 and 9, then ONE confirmation digit between 0 and 4: the
// confirmation digit sends the trade. Over is the inverse: at least 3 in a row between 0 and 4, then one between 5 and 9.
// It replaces the single entry digit as the way IN (same as before, Run waits for it once and then trades on). A confirmation
// digit that arrives before 3 are in a row starts the count again.
export const PATTERN_MIN_RUN = 3;
/** How many recent digits the runner keeps to count the run (a run longer than this is just as good as one this long). */
export const PATTERN_TAIL = 60;

const LOW_DIGITS: readonly number[] = [0, 1, 2, 3, 4];
const HIGH_DIGITS: readonly number[] = [5, 6, 7, 8, 9];

export type PatternRule = {
    /** How many digits of the "against" band must come in a row. */
    need: number;
    against: readonly number[];
    confirm: readonly number[];
    againstText: string;
    confirmText: string;
};

/** The rule for a contract. Undefined for Even / Odd and anything else: those keep their entry digit. */
export const patternRule = (side: string): PatternRule | undefined => {
    if (side === 'UNDER') return { need: PATTERN_MIN_RUN, against: HIGH_DIGITS, confirm: LOW_DIGITS, againstText: '5-9', confirmText: '0-4' };
    if (side === 'OVER') return { need: PATTERN_MIN_RUN, against: LOW_DIGITS, confirm: HIGH_DIGITS, againstText: '0-4', confirmText: '5-9' };
    return undefined;
};

/** How many digits of the "against" band end `digits`, in a row. 0 when the newest digit is not in it (or the side has no pattern). */
export const patternRun = (side: string, digits: readonly number[]): number => {
    const rule = patternRule(side);
    if (!rule) return 0;
    let run = 0;
    for (let i = digits.length - 1; i >= 0 && rule.against.includes(digits[i]); i -= 1) run += 1;
    return run;
};

/**
 * Called on every live tick while a trade is due. `run` is the run that stood BEFORE this digit. Fires when this digit is in the
 * confirmation band and the run before it was long enough. An "against" digit makes the run longer; a confirmation digit that came
 * too early only breaks it.
 */
export const patternGate = (side: string, run: number, tickDigit: number | null): GateDecision => {
    const rule = patternRule(side);
    if (!rule) return { fire: false, reason: 'no-entry' };
    if (tickDigit === null || !Number.isInteger(tickDigit)) return { fire: false, reason: 'no-tick' };
    if (rule.against.includes(tickDigit)) return { fire: false, reason: 'building' };
    if (rule.confirm.includes(tickDigit)) return run >= rule.need ? { fire: true, reason: 'hit' } : { fire: false, reason: 'broken' };
    return { fire: false, reason: 'waiting' };
};

/** One plain line for the page and the log. `run` counts the digits already in a row. */
export const patternHeadline = (phase: EntryPhase, side: string, run: number, label: string): string => {
    const rule = patternRule(side);
    if (!rule) return '';
    const need = `${rule.need}+ digits in a row between ${rule.againstText}, then one between ${rule.confirmText}`;
    if (phase === 'entered') return `The pattern is complete: ${label} sent.`;
    if (phase === 'waiting') {
        return run >= rule.need
            ? `${run} digits in a row between ${rule.againstText}. The next digit between ${rule.confirmText} sends ${label}.`
            : `Waiting to trade ${label}: ${run} of ${rule.need} digits in a row between ${rule.againstText} so far, then one between ${rule.confirmText}.`;
    }
    if (phase === 'signal') return `Entry for ${label}: ${need}. Run waits for it once, then keeps trading.`;
    return `Entry for ${label}: ${need}.`;
};
