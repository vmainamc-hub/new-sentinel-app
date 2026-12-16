// ORACLE RESULTS LOG: a passive record of every signal that was traded and every run under it.
//
// It only WRITES DOWN what the Oracle page already did. Nothing here reads back into scanning, buying, staking or stopping,
// and every public function swallows its own errors, so a full or blocked storage can never disturb a trade.
// Kept in this browser only (localStorage), newest signal first.
import type { OracleSignal } from './oracle-engine';

export const RESULTS_LOG_KEY = 'oracle_results_log_v1';
export const RESULTS_LOG_MAX_SIGNALS = 200;

export type LoggedDigit = { digit: number; pct: number; move: 'RISING' | 'FALLING' | 'FLAT'; side: 'win' | 'lose' };

export type LoggedSignal = {
    id: string;
    at: number;
    symbol: string;
    name: string;
    contract: string;
    /** The percentage shown on the signal card. */
    strength: number;
    tier: string;
    risk: string | null;
    /** The entry digit the signal suggested. */
    suggestedEntry: number | null;
    digits: LoggedDigit[];
    checks: { label: string; ok: boolean; detail: string }[];
};

export type LoggedRun = {
    id: string;
    at: number;
    contract: string;
    /** The entry digit whose print sent this trade; null when it went out without waiting for one. */
    entryDigit: number | null;
    paper: boolean;
    stake: number | null;
    account: string;
    /** null until the trade settles. */
    won: boolean | null;
    profit: number | null;
    exitDigit: number | null;
};

export type SignalRecord = LoggedSignal & { runs: LoggedRun[] };

let records: SignalRecord[] | null = null;
const listeners = new Set<() => void>();

const load = (): SignalRecord[] => {
    if (records) return records;
    try {
        const saved = JSON.parse(window.localStorage.getItem(RESULTS_LOG_KEY) ?? '[]');
        records = Array.isArray(saved) ? saved : [];
    } catch {
        records = [];
    }
    return records as SignalRecord[];
};

const save = (next: SignalRecord[]) => {
    records = next;
    try {
        window.localStorage.setItem(RESULTS_LOG_KEY, JSON.stringify(next));
    } catch {
        // storage full or blocked: the log lives in memory until the page closes
    }
    listeners.forEach(listener => listener());
};

const quietly = (work: () => void) => {
    try {
        work();
    } catch (error) {
        console.debug('Oracle results log skipped.', error);
    }
};

export const getResultsLog = (): SignalRecord[] => load();

export const subscribeResultsLog = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

export const clearResultsLog = (): void => quietly(() => save([]));

/** What the signal card showed, taken the moment the signal appeared. */
export function snapshotSignal(signal: OracleSignal, at: number = Date.now()): LoggedSignal | null {
    try {
        const side =
            (win: boolean) =>
            (d: { digit: number; pct: number; move: LoggedDigit['move'] }): LoggedDigit => ({
                digit: d.digit,
                pct: Math.round(d.pct * 10) / 10,
                move: d.move,
                side: win ? 'win' : 'lose',
            });
        const p = signal.psychology;
        const digits = p ? [...p.losing.digits.map(side(false)), ...p.winning.digits.map(side(true))] : [];
        return {
            id: `${at}-${signal.symbol}-${signal.contractType}${signal.barrier ?? ''}`,
            at,
            symbol: signal.symbol,
            name: signal.name,
            contract: signal.barrier === null ? signal.contractType : `${signal.contractType} ${signal.barrier}`,
            strength: signal.deviation,
            tier: signal.tier,
            risk: signal.risk,
            suggestedEntry: (signal as { entry?: { digit?: number } | null }).entry?.digit ?? null,
            digits: digits.sort((a, b) => a.digit - b.digit),
            checks: signal.checks.map(c => ({ label: c.label, ok: c.ok, detail: c.detail })),
        };
    } catch {
        return null;
    }
}

/** A trade was bought (or a paper trade opened) under a signal. The signal enters the log with its first trade. */
export function logRunOpened(
    signal: LoggedSignal | null,
    run: Pick<LoggedRun, 'id' | 'contract' | 'entryDigit' | 'paper' | 'stake' | 'account'> & { at?: number }
): void {
    quietly(() => {
        if (!signal) return;
        const all = load();
        if (all.some(s => s.runs.some(r => r.id === run.id))) return;
        const added: LoggedRun = { at: Date.now(), ...run, won: null, profit: null, exitDigit: null };
        const existing = all.find(s => s.id === signal.id);
        const next = existing
            ? all.map(s => (s === existing ? { ...s, runs: [...s.runs, added] } : s))
            : [{ ...signal, runs: [added] }, ...all].slice(0, RESULTS_LOG_MAX_SIGNALS);
        save(next);
    });
}

/** The last digit of a quote as Deriv displays it (a string keeps its trailing zero). */
export const lastDigitOf = (quote: unknown): number | null => {
    if (typeof quote !== 'string') return null;
    const last = quote.replace(/[^0-9]/g, '').slice(-1);
    return last === '' ? null : Number(last);
};

export function logRunSettled(
    id: string,
    result: { won: boolean; profit: number | null; exitDigit: number | null }
): void {
    quietly(() => {
        const all = load();
        if (!all.some(s => s.runs.some(r => r.id === id && r.won === null))) return;
        save(all.map(s => ({ ...s, runs: s.runs.map(r => (r.id === id ? { ...r, ...result } : r)) })));
    });
}

export type Tally = { trades: number; wins: number; losses: number; profit: number };

/** Settled trades only. Real and paper are counted apart by the caller. */
export const tally = (runs: readonly LoggedRun[]): Tally => {
    const settled = runs.filter(r => r.won !== null);
    const wins = settled.filter(r => r.won).length;
    return {
        trades: settled.length,
        wins,
        losses: settled.length - wins,
        profit: Math.round(settled.reduce((t, r) => t + (r.profit ?? 0), 0) * 100) / 100,
    };
};

export function resultsCsv(all: readonly SignalRecord[]): string {
    const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = [
        'signal time',
        'market',
        'signal contract',
        'signal %',
        'tier',
        'risk',
        'digits',
        'run',
        'run time',
        'run contract',
        'entry digit',
        'exit digit',
        'stake',
        'profit',
        'result',
        'type',
        'account',
    ];
    const rows = all.flatMap(s =>
        s.runs.map((r, i) => [
            new Date(s.at).toISOString(),
            s.name,
            s.contract,
            s.strength,
            s.tier,
            s.risk,
            s.digits.map(d => `${d.digit}:${d.pct}% ${d.move.toLowerCase()}`).join('; '),
            i + 1,
            new Date(r.at).toISOString(),
            r.contract,
            r.entryDigit,
            r.exitDigit,
            r.stake,
            r.profit,
            r.won === null ? 'open' : r.won ? 'won' : 'lost',
            r.paper ? 'paper' : 'real',
            r.account,
        ])
    );
    return [head, ...rows].map(row => row.map(cell).join(',')).join('\n');
}
