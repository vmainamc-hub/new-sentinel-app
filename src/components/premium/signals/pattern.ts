// PATTERN LAB. Takes each load signal (a card's Load button appearing), waits for its entry digit, records the
// runs from there, then looks for conditions that did better than a fair feed. It only reads the cards: it never creates, changes or
// blocks a signal.
//
// A strategy is found on the older two thirds of the journal and checked on the newer third it never saw. Once
// saved it is judged only on signals that arrive afterwards.
import localforage from 'localforage';
import { toRuns } from './entry-runs';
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
    /**
     * The closing digit of each signal run (recovery runs are left out). Run 1 opens on the entry digit: 3 7 2 7
     * is two runs, 3→7 and 2→7.
     */
    closes: number[];
    /** Raw material for study outside the app. */
    symbol: string;
    entryDigit: number;
    /** Whether the entry digit has printed, and how many ticks it took. */
    entered: boolean;
    waited: number;
    /** Up to 30 digits before the entry digit, oldest first. */
    before: number[];
    /** Every digit after the entry digit: the close of run 1, then the open and close of each later run. */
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

export type Run = {
    open: number;
    close: number;
    /** 0 on a signal run, otherwise 1–3: which run of the recovery this is. */
    recovery: number;
    /** Against the signal contract on a signal run; a recovery run is judged on the two recovery contracts. */
    won: boolean;
    over3: boolean;
    under6: boolean;
};

/** Every finished run in order. A loss inside a recovery does not restart the count. */
export function labelRuns(row: Pick<Row, 'entryDigit' | 'after' | 'winners'>): Run[] {
    let left = 0;
    return toRuns([row.entryDigit, ...row.after]).map(([open, close]) => {
        const recovery = left ? RECOVERY_RUNS - left + 1 : 0;
        const won = row.winners.includes(close);
        if (left) left -= 1;
        else if (!won) left = RECOVERY_RUNS;
        return { open, close, recovery, won, over3: close > 3, under6: close < 6 };
    });
}

const signalCloses = (runs: Run[]) => runs.filter(r => !r.recovery).map(r => r.close);

/** Ten signal runs, and any recovery they opened has had all its runs. */
export function isComplete(runs: Run[]): boolean {
    if (signalCloses(runs).length < RUNS) return false;
    const last = runs[runs.length - 1];
    return last.recovery ? last.recovery === RECOVERY_RUNS : last.won;
}

/** Recovery runs across records, and how each recovery contract did on them. */
export function recoveryScore(rows: Row[]) {
    const runs = rows.flatMap(labelRuns).filter(r => r.recovery);
    return {
        runs: runs.length,
        over3: runs.filter(r => r.over3).length,
        under6: runs.filter(r => r.under6).length,
    };
}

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
/** Signal runs recorded from the entry digit. Recovery runs are recorded on top of these. */
export const RUNS = 10;
/** After a losing signal run, this many runs are recorded as recoveries. */
export const RECOVERY_RUNS = 3;
/** A load signal whose entry digit has not printed after this many ticks is dropped. */
export const ENTRY_WAIT = 50;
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

const result = (won: boolean) => (won ? 'win' : 'loss');

/** One line per run, so signal and recovery runs can be filtered and counted directly. */
export function toCsv(rows: Row[]): string {
    const keys = (Object.keys(FEATURE_NAMES) as Array<keyof Features>).filter(k => k !== 'entryDigit');
    const head = [
        'record',
        'time',
        'symbol',
        'side',
        ...keys,
        'entryDigit',
        ...READINGS,
        'ticksWaited',
        'digitsBefore',
        'run',
        'runType',
        'recoveryStep',
        'openDigit',
        'closeDigit',
        'signalResult',
        'recoveryOver3',
        'recoveryUnder6',
    ];
    const lines = rows.flatMap((r, i) => {
        const shared = [
            i + 1,
            new Date(r.at).toISOString(),
            r.symbol,
            r.side,
            ...keys.map(k => r.features[k]),
            r.entryDigit,
            ...READINGS.map(k => r.readings[k] ?? ''),
            r.waited,
            r.before.join(' '),
        ];
        return labelRuns(r).map((run, n) => [
            ...shared,
            n + 1,
            run.recovery ? 'recovery' : 'signal',
            run.recovery || '',
            run.open,
            run.close,
            run.recovery ? '' : result(run.won),
            run.recovery ? result(run.over3) : '',
            run.recovery ? result(run.under6) : '',
        ]);
    });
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

export type NewRow = Omit<Row, 'closes' | 'after' | 'before' | 'entered' | 'waited'>;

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
                // Records saved before recoveries counted every run as a signal run.
                const kept = (stored ?? []).map(r => ({ ...r, closes: signalCloses(labelRuns(r)) }));
                this.rows = [...kept, ...this.rows].slice(-KEEP);
            })
            .catch(() => {})
            .then(() => {
                this.loaded = true;
            });
    }

    /**
     * One new tick on a market. `loadable` is the contract whose Load buttons are showing, or null. A load signal
     * is followed to the end even if the buttons disappear; meanwhile that market takes no new one.
     */
    onTick(symbol: string, digits: number[], loadable: string | null, card: () => NewRow) {
        const digit = digits[digits.length - 1];
        const open = this.watching.get(symbol);
        if (open) this.follow(open, digit, digits);
        if (loadable === null) {
            this.showing.delete(symbol);
        } else if (this.showing.get(symbol) !== loadable && !this.watching.has(symbol)) {
            this.showing.set(symbol, loadable);
            this.watching.set(symbol, { ...card(), entered: false, waited: 0, before: [], closes: [], after: [] });
        }
    }

    private follow(row: Row, digit: number, digits: number[]) {
        if (!row.entered) {
            if (digit === row.entryDigit) {
                row.entered = true;
                row.before = digits.slice(-31, -1);
            } else if (++row.waited >= ENTRY_WAIT) {
                this.watching.delete(row.symbol);
            }
            return;
        }
        row.after.push(digit);
        // Run 1 closes on the first tick after the entry digit, then every second tick.
        if (row.after.length % 2 !== 1) return;
        const runs = labelRuns(row);
        row.closes = signalCloses(runs);
        if (!isComplete(runs)) return;
        this.watching.delete(row.symbol);
        this.rows = [...this.rows, row].slice(-KEEP);
        this.persist();
    }

    private persist() {
        // Never write before the stored rows are back, or they would be lost.
        if (!this.loaded) return;
        void Promise.resolve(this.db.set(this.rows)).catch(() => {});
    }

    /** Ticks will be missed, so unfinished load signals are dropped rather than recorded short. */
    stop() {
        this.watching.clear();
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
