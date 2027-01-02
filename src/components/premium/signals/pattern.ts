// PATTERN LAB. Records each load signal (a card's Load button appearing) with the digits that came next, then
// looks for conditions that did better than a fair feed. It only reads the cards: it never creates, changes or
// blocks a signal.
//
// A strategy is found on the older two thirds of the journal and checked on the newer third it never saw. Once
// saved it is judged only on signals that arrive afterwards.
import localforage from 'localforage';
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
    status: string;
};

export type Readings = {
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
    /** The closing digit of each run that followed: the 2nd, 4th, 6th … of `after`. */
    closes: number[];
    /** Raw material for study outside the app. */
    symbol: string;
    entryDigit: number;
    /** Up to 30 digits seen when the record started, oldest first. */
    before: number[];
    /** The digits that came next, opening and closing ticks alike. */
    after: number[];
    /** The card's other figures when the record started. */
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
    status: 'Card status',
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
const KEEP = 20000;
/** Digits recorded after each card: five runs. */
export const NEXT_TICKS = 10;
const STRATEGY_KEY = 'signals.strategy';

export function features(input: {
    contract: string;
    symbol: string;
    entryDigit: number;
    winners: number[];
    /** Digits seen when the record starts. */
    before: number[];
    guardOpen: boolean;
    status: string;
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
        status: input.status,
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
    'score',
    'rank',
    'direction',
    'recent',
    'entryRate',
    'losingNow',
    'losingUsual',
];

/** Where the entry digit first printed (1 = next tick) and whether the tick after it won. */
function afterEntry(row: Row): [at: number | '', won: 0 | 1 | ''] {
    const i = row.after.indexOf(row.entryDigit);
    if (i < 0) return ['', ''];
    const next = row.after[i + 1];
    return [i + 1, next === undefined ? '' : row.winners.includes(next) ? 1 : 0];
}

/** One line per record. Digit lists are space separated. */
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
        'entryDigitAt',
        'wonAfterEntry',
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
        ...afterEntry(r),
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

export type RowStore = { get: () => Promise<Row[] | null>; set: (rows: Row[]) => unknown };

// IndexedDB through localforage: room for far more rows than localStorage.
const database = (): RowStore => {
    const db = localforage.createInstance({ name: 'signal-patterns' });
    return { get: () => db.getItem<Row[]>('rows'), set: rows => db.setItem('rows', rows) };
};

export type NewRow = Omit<Row, 'closes' | 'after'>;

export class Journal {
    private rows: Row[] = [];
    private watching = new Map<string, Row>();
    /** The contract each market is offering to load, so one appearance is recorded once. */
    private showing = new Map<string, string>();
    private saved: Strategy[] = load<Strategy[]>(STRATEGY_KEY, []);
    private loaded = false;
    readonly ready: Promise<void>;

    constructor(private db: RowStore = database()) {
        this.ready = db
            .get()
            .then(stored => {
                this.rows = [...(stored ?? []), ...this.rows].slice(-KEEP);
            })
            .catch(() => {})
            .then(() => {
                this.loaded = true;
            });
    }

    /**
     * One new tick on a market. `loadable` is the contract whose Load buttons are showing, or null. A record
     * starts each time they appear and follows the next digits even if they disappear again.
     */
    onTick(symbol: string, digit: number, loadable: string | null, card: () => NewRow) {
        const open = this.watching.get(symbol);
        if (open) {
            open.after.push(digit);
            if (open.after.length % 2 === 0) open.closes.push(digit);
            if (open.after.length >= NEXT_TICKS) this.finish(symbol);
        }
        if (loadable === null) {
            this.showing.delete(symbol);
        } else if (this.showing.get(symbol) !== loadable) {
            this.showing.set(symbol, loadable);
            this.finish(symbol);
            this.watching.set(symbol, { ...card(), closes: [], after: [] });
        }
    }

    private finish(symbol: string) {
        const row = this.watching.get(symbol);
        this.watching.delete(symbol);
        // A record cut short before one whole run says nothing.
        if (!row || !row.closes.length) return;
        this.rows = [...this.rows, row].slice(-KEEP);
        this.persist();
    }

    private persist() {
        // Never write before the stored rows are back, or they would be lost.
        if (!this.loaded) return;
        void Promise.resolve(this.db.set(this.rows)).catch(() => {});
    }

    /** Ticks will be missed, so keep whole runs already seen and start afresh. */
    stop() {
        [...this.watching.keys()].forEach(symbol => this.finish(symbol));
        this.showing.clear();
        this.persist();
    }

    list = () => this.rows;
    /** Records still collecting their next digits. */
    current = () => [...this.watching.values()];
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
        this.watching.clear();
        this.persist();
    }
}
