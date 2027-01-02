// PATTERN LAB. Records what each signal did, then looks for conditions that did better than a fair feed.
// It only reads signals: it never creates, changes or blocks one.
//
// A strategy is found on the older two thirds of the journal and checked on the newer third it never saw. Once
// saved it is judged only on signals that arrive afterwards.
import { ENTRY_RUNS } from './entry-runs';
import { NOW_TICKS, readLosers, USUAL_TICKS } from './steady';

export type Side = 'OVER' | 'UNDER';

/** What was knowable before the entry digit printed. */
export type Features = {
    contract: string;
    market: string;
    speed: '1s' | 'standard';
    entryDigit: string;
    recentWinners: 'cold' | 'usual' | 'hot';
    losingDigits: 'falling' | 'level' | 'rising' | 'unknown';
    guard: 'passed' | 'held';
};

export type Readings = {
    state?: string;
    score?: number;
    rank?: number;
    direction?: string | null;
    recent?: number | null;
    entryRate?: number | null;
    losingNow?: number;
    losingUsual?: number;
};

export type Row = {
    at: number;
    side: Side;
    winners: number[];
    features: Features;
    /** The closing digit of each of the runs that followed the entry digit. */
    closes: number[];
    /** Raw material for study outside the app. */
    symbol: string;
    entryDigit: number;
    /** Up to 30 digits before the entry digit, oldest first. */
    before: number[];
    /** Every digit after it, opening and closing ticks alike. */
    after: number[];
    /** What the card said about the signal when its entry digit printed. */
    readings: Readings;
};

export const FEATURE_NAMES: Record<keyof Features, string> = {
    contract: 'Contract',
    market: 'Market',
    speed: 'Speed',
    entryDigit: 'Entry digit',
    recentWinners: 'Winners in the last 10',
    losingDigits: 'Losing digits',
    guard: 'Steady guard',
};

export type Condition = { key: keyof Features; value: string };
export type Score = { signals: number; runs: number; wins: number; expected: number; z: number };
export type Strategy = { side: Side; conditions: Condition[]; savedAt: number };
export type Finding = { side: Side; conditions: Condition[]; found: Score; check: Score; holds: boolean };

export const MIN_SIGNALS = 120;
const MIN_FOUND = 40;
const MIN_CHECK = 20;
/** Standard errors above fair needed on the unseen signals. */
const PASS_Z = 2;
const KEEP = 3000;
const JOURNAL_KEY = 'signals.journal';
const STRATEGY_KEY = 'signals.strategy';

export function features(input: {
    contract: string;
    symbol: string;
    entryDigit: number;
    winners: number[];
    /** Digits up to, not including, the entry digit. */
    before: number[];
    guardOpen: boolean;
}): Features {
    const { before, winners } = input;
    const last = before.slice(-10);
    const wins = last.filter(d => winners.includes(d)).length;
    const fair = winners.length;
    const losers = readLosers(before, winners);
    const known = before.length >= Math.max(NOW_TICKS, USUAL_TICKS);
    const drift = losers.now - losers.usual;
    return {
        contract: input.contract,
        market: input.symbol,
        speed: input.symbol.startsWith('1HZ') ? '1s' : 'standard',
        entryDigit: String(input.entryDigit),
        recentWinners: wins <= fair - 2 ? 'cold' : wins >= fair + 2 ? 'hot' : 'usual',
        losingDigits: !known ? 'unknown' : drift > 3 ? 'rising' : drift < -3 ? 'falling' : 'level',
        guard: input.guardOpen ? 'passed' : 'held',
    };
}

export function score(rows: Row[]): Score {
    let runs = 0;
    let wins = 0;
    let expected = 0;
    let variance = 0;
    rows.forEach(row => {
        const p = row.winners.length / 10;
        row.closes.forEach(d => {
            runs += 1;
            wins += row.winners.includes(d) ? 1 : 0;
            expected += p;
            variance += p * (1 - p);
        });
    });
    return { signals: rows.length, runs, wins, expected, z: variance ? (wins - expected) / Math.sqrt(variance) : 0 };
}

export const matches = (f: Features, conditions: Condition[]) => conditions.every(c => f[c.key] === c.value);

/** The best one or two conditions for a side on the older rows, then their result on the newer ones. */
export function findStrategy(rows: Row[], side: Side): Finding | null {
    const mine = rows.filter(r => r.side === side);
    if (mine.length < MIN_SIGNALS) return null;
    const cut = Math.floor((mine.length * 2) / 3);
    const older = mine.slice(0, cut);
    const newer = mine.slice(cut);

    const singles = new Map<string, Condition>();
    older.forEach(r =>
        (Object.keys(r.features) as Array<keyof Features>).forEach(key =>
            singles.set(`${key}=${r.features[key]}`, { key, value: r.features[key] })
        )
    );
    const list = [...singles.values()];
    const candidates = list.flatMap((a, i) => [
        [a],
        ...list.slice(i + 1).flatMap(b => (a.key === b.key ? [] : [[a, b]])),
    ]);

    let best: { conditions: Condition[]; found: Score } | null = null;
    for (const conditions of candidates) {
        const found = score(older.filter(r => matches(r.features, conditions)));
        if (found.signals >= MIN_FOUND && found.z > (best?.found.z ?? 0)) best = { conditions, found };
    }
    if (!best) return null;
    const check = score(newer.filter(r => matches(r.features, best.conditions)));
    return { side, ...best, check, holds: check.signals >= MIN_CHECK && check.z >= PASS_Z };
}

/** A saved strategy's results on signals that arrived after it was saved. */
export const forward = (rows: Row[], s: Strategy) =>
    score(rows.filter(r => r.side === s.side && r.at > s.savedAt && matches(r.features, s.conditions)));

const READINGS: Array<keyof Readings> = [
    'state',
    'score',
    'rank',
    'direction',
    'recent',
    'entryRate',
    'losingNow',
    'losingUsual',
];

/** One line per signal. Digit lists are space separated. */
export function toCsv(rows: Row[]): string {
    const keys = (Object.keys(FEATURE_NAMES) as Array<keyof Features>).filter(k => k !== 'entryDigit');
    const head = [
        'time',
        'symbol',
        'side',
        ...keys,
        'entryDigit',
        ...READINGS,
        'digitsBefore',
        'digitsAfter',
        'closingDigits',
        'runsWon',
        'runs',
    ];
    const lines = rows.map(r => [
        new Date(r.at).toISOString(),
        r.symbol,
        r.side,
        ...keys.map(k => r.features[k]),
        r.entryDigit,
        ...READINGS.map(k => r.readings[k] ?? ''),
        r.before.join(' '),
        r.after.join(' '),
        r.closes.join(' '),
        r.closes.filter(d => r.winners.includes(d)).length,
        r.closes.length,
    ]);
    return [head, ...lines].map(l => l.join(',')).join('\n');
}

const load = <T>(key: string, fallback: T): T => {
    try {
        return JSON.parse(window.localStorage.getItem(key) ?? 'null') ?? fallback;
    } catch {
        return fallback;
    }
};
const store = (key: string, value: unknown) => {
    try {
        window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
        /* kept until the page reloads */
    }
};

type Open = { row: Row };

export class Journal {
    private rows: Row[] = load<Row[]>(JOURNAL_KEY, []);
    private open: Open[] = [];
    private saved: Strategy[] = load<Strategy[]>(STRATEGY_KEY, []);

    /** Call when a signal's entry digit has just printed. */
    enter(row: Omit<Row, 'closes' | 'after'>) {
        this.open.push({ row: { ...row, closes: [], after: [] } });
    }

    /** Runs are back to back: the closing digit is the 1st, 3rd, 5th … tick after the entry digit. */
    onTick(symbol: string, digit: number) {
        this.open.forEach(({ row }) => {
            if (row.symbol !== symbol) return;
            row.after.push(digit);
            if (row.after.length % 2 === 1) row.closes.push(digit);
        });
        const done = this.open.filter(o => o.row.closes.length >= ENTRY_RUNS);
        if (!done.length) return;
        this.open = this.open.filter(o => o.row.closes.length < ENTRY_RUNS);
        this.rows = [...this.rows, ...done.map(o => o.row)].slice(-KEEP);
        store(JOURNAL_KEY, this.rows);
    }

    /** Ticks were missed, so unfinished signals cannot be followed. */
    dropOpen() {
        this.open = [];
    }

    list = () => this.rows;
    strategies = () => this.saved;

    save(strategy: Strategy) {
        this.saved = [...this.saved.filter(s => s.side !== strategy.side), strategy];
        store(STRATEGY_KEY, this.saved);
    }

    remove(side: Side) {
        this.saved = this.saved.filter(s => s.side !== side);
        store(STRATEGY_KEY, this.saved);
    }

    clear() {
        this.rows = [];
        this.open = [];
        store(JOURNAL_KEY, this.rows);
    }
}
