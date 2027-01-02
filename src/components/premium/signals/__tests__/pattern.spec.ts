import {
    features,
    findStrategy,
    forward,
    isComplete,
    Journal,
    labelRuns,
    MIN_SIGNALS,
    type Row,
    score,
    toCsv,
} from '../pattern';

const winners = [3, 4, 5, 6, 7, 8, 9];
const row = (at: number, entryDigit: number, closes: number[]): Row => ({
    at,
    symbol: 'R_10',
    entryDigit,
    entered: true,
    waited: 2,
    before: [1, 2, 3],
    after: closes,
    readings: { score: 80 },
    side: 'OVER',
    winners,
    closes,
    features: features({
        contract: 'Over 2',
        symbol: 'R_10',
        entryDigit,
        winners,
        before: Array.from({ length: 300 }, (_, i) => i % 10),
        guardOpen: true,
        status: 'signal',
    }),
});

beforeEach(() => window.localStorage.clear());

const memory = (rows: Row[] = []) => {
    let kept = rows;
    return { get: async () => kept, set: (next: Row[]) => (kept = next), kept: () => kept };
};

const record = (journal: Journal, digits: number[], loadable: string | null) => {
    const seen: number[] = [];
    digits.forEach(d => {
        seen.push(d);
        journal.onTick('R_10', seen, loadable, () => row(1, 4, []));
    });
};

// Nine more runs after run 1: open 1, close 9.
const nineRuns = Array.from({ length: 9 }, () => [1, 9]).flat();

it('waits for the entry digit, then records ten signal runs and any recovery owed', async () => {
    const db = memory();
    const journal = new Journal(db);
    await journal.ready;
    record(journal, [1, 2, 3], null);
    expect(journal.current()).toHaveLength(0);

    const seen: number[] = [];
    const feed = (digits: number[]) =>
        digits.forEach(d => {
            seen.push(d);
            journal.onTick('R_10', seen, 'Over 2', () => row(1, 4, []));
        });
    feed([5, 6, 7]);
    expect(journal.current()[0]).toMatchObject({ entered: false, after: [] });
    // Nine winning runs, then the tenth loses: the record stays open for its recovery.
    feed([4, 7, ...nineRuns.slice(0, -2), 1, 0]);
    expect(journal.current()[0].closes).toHaveLength(10);
    feed([1, 5, 1, 8]);
    expect(journal.list()).toHaveLength(0);
    feed([1, 2]);
    const saved = journal.list()[0];
    expect(saved.closes).toEqual([7, 9, 9, 9, 9, 9, 9, 9, 9, 0]);
    expect(labelRuns(saved).map(r => r.recovery)).toEqual([...Array(10).fill(0), 1, 2, 3]);

    // The button never went away, so it is the same load signal.
    feed([1, 2]);
    expect(journal.current()).toHaveLength(0);
    expect(db.kept()).toHaveLength(1);
});

it('marks the three runs after a loss as recoveries and judges them on both contracts', () => {
    // 4→7 win, 2→0 loss, then R1 1→5, R2 1→8, R3 1→2, then 1→9 is a signal run again.
    const runs = labelRuns({ entryDigit: 4, after: [7, 2, 0, 1, 5, 1, 8, 1, 2, 1, 9], winners });
    expect(runs.map(r => r.recovery)).toEqual([0, 0, 1, 2, 3, 0]);
    expect(runs[2]).toMatchObject({ close: 5, over3: true, under6: true });
    expect(runs[3]).toMatchObject({ close: 8, over3: true, under6: false });
    expect(runs[4]).toMatchObject({ close: 2, over3: false, under6: true });
    expect(isComplete(runs)).toBe(false);

    const made = { ...row(1, 4, []), after: [7, 2, 0, 1, 5] };
    const [head, ...lines] = toCsv([made]).split('\n');
    const cells = (line: string) => Object.fromEntries(head.split(',').map((h, i) => [h, line.split(',')[i]]));
    expect(lines).toHaveLength(3);
    expect(cells(lines[1])).toMatchObject({ runType: 'signal', closeDigit: '0', signalResult: 'loss' });
    expect(cells(lines[2])).toMatchObject({ runType: 'recovery', recoveryStep: '1', recoveryOver3: 'win' });
});

it('follows a load signal after the button goes, and never saves one cut short', async () => {
    const db = memory([row(0, 4, [9])]);
    const journal = new Journal(db);
    await journal.ready;
    record(journal, [5], 'Over 2');
    record(journal, [4, 7, 8, 9], null);
    expect(journal.current()[0].after).toEqual([7, 8, 9]);
    journal.stop();
    expect(journal.list()).toHaveLength(1);
    expect(db.kept()).toHaveLength(1);
    record(journal, [5, ...Array(60).fill(6)], 'Over 2');
    expect(journal.current()).toHaveLength(0);
});

it('trusts a pattern only when it also holds on signals it was not found on', () => {
    // Entry digit 4 wins every run and entry digit 6 loses every run, early and late alike.
    const real = Array.from({ length: 300 }, (_, i) => row(i, i % 2 ? 6 : 4, i % 2 ? [0, 0, 0] : [9, 9, 9]));
    const found = findStrategy(real, 'OVER')!;
    expect(found.conditions).toContainEqual({ key: 'entryDigit', value: '4' });
    expect(found.holds).toBe(true);

    // The same pattern that disappears in the newer third must be rejected.
    const faded = real.map((r, i) => (i < 200 ? r : { ...r, closes: i % 2 ? [9, 9, 9] : [0, 0, 0] }));
    expect(findStrategy(faded, 'OVER')!.holds).toBe(false);
    expect(findStrategy(real.slice(0, MIN_SIGNALS - 1), 'OVER')).toBeNull();
    expect(findStrategy(real, 'UNDER')).toBeNull();
});

it('judges a saved strategy only on later signals', () => {
    const rows = [row(1, 4, [9, 9, 9]), row(10, 4, [0, 9, 9]), row(11, 6, [9, 9, 9])];
    const saved = { side: 'OVER' as const, conditions: [{ key: 'entryDigit' as const, value: '4' }], savedAt: 5 };
    expect(forward(rows, saved)).toMatchObject({ signals: 1, runs: 3, wins: 2 });
    expect(score(rows).runs).toBe(9);
});
