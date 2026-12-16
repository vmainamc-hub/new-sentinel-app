import { contractSides, readBarrier, readPsychology } from '../digit-psychology';
import { readOverUnder } from '../over-under';

type Counts = Record<number, number>;

/** `n` ticks holding exactly the given count of each digit (the counts must add up to n), mixed without randomness. */
const exact = (n: number, counts: Counts): number[] => {
    const pool: number[] = [];
    for (const [d, c] of Object.entries(counts)) for (let i = 0; i < c; i += 1) pool.push(Number(d));
    if (pool.length !== n) throw new Error(`counts add up to ${pool.length}, not ${n}`);
    // a stride coprime with n mixes the block without randomness
    return pool.map((_, i) => pool[(i * 7) % n]);
};

/** 1,000 ticks: 800 older then 200 recent. */
const board = (older: Counts, recent: Counts): number[] => [...exact(800, older), ...exact(200, recent)];

const OVER2 = { side: 'OVER' as const, param: 2 };
const UNDER7 = { side: 'UNDER' as const, param: 7 };

/** Over 2: 0, 1, 2 at or above 10% and not increasing; 3-7 a little low and falling; 8 and 9 low and increasing fast. */
const goodOver2 = () =>
    board(
        { 0: 88, 1: 88, 2: 84, 3: 80, 4: 80, 5: 80, 6: 80, 7: 80, 8: 70, 9: 70 },
        { 0: 20, 1: 20, 2: 20, 3: 18, 4: 18, 5: 18, 6: 19, 7: 19, 8: 24, 9: 24 }
    );

describe('Oracle barrier digit', () => {
    it('passes when the barrier is at or above 10% and not increasing', () => {
        const r = readBarrier(goodOver2(), OVER2);
        expect(r.digit).toBe(2);
        expect(r.pct).toBeGreaterThanOrEqual(10);
        expect(r.pass).toBe(true);
    });

    it('fails a barrier under 10%', () => {
        const low = board(
            { 0: 88, 1: 88, 2: 70, 3: 80, 4: 80, 5: 80, 6: 80, 7: 80, 8: 77, 9: 77 },
            { 0: 20, 1: 20, 2: 20, 3: 18, 4: 18, 5: 18, 6: 19, 7: 19, 8: 24, 9: 24 }
        );
        const r = readBarrier(low, OVER2);
        expect(r.pct).toBeLessThan(10);
        expect(r.shareOk).toBe(false);
        expect(r.pass).toBe(false);
    });

    it('fails a barrier that is above 10% but increasing', () => {
        const rising = board(
            { 0: 88, 1: 88, 2: 80, 3: 80, 4: 80, 5: 80, 6: 80, 7: 80, 8: 72, 9: 72 },
            { 0: 20, 1: 20, 2: 30, 3: 16, 4: 16, 5: 16, 6: 16, 7: 16, 8: 25, 9: 25 }
        );
        const r = readBarrier(rising, OVER2);
        expect(r.pct).toBeGreaterThanOrEqual(10);
        expect(r.move).toBe('RISING');
        expect(r.pass).toBe(false);
    });

    it('never signals a contract whose barrier breaks the rule', () => {
        const low = board(
            { 0: 88, 1: 88, 2: 70, 3: 80, 4: 80, 5: 80, 6: 80, 7: 80, 8: 77, 9: 77 },
            { 0: 20, 1: 20, 2: 20, 3: 18, 4: 18, 5: 18, 6: 19, 7: 19, 8: 24, 9: 24 }
        );
        const read = readOverUnder('R_10', low, OVER2);
        expect(read?.tier).toBeNull();
        expect(read?.layers.find(l => l.key === 'barrier')?.hard).toBe(true);
    });

    it('uses the barrier of an Under contract too', () => {
        const mirrored = goodOver2().map(d => 9 - d);
        // Over 2 mirrors to Under 7
        expect(readBarrier(mirrored, UNDER7).digit).toBe(7);
        expect(readBarrier(mirrored, UNDER7).pass).toBe(true);
    });
});

describe('Oracle digit psychology', () => {
    it('splits the digits into the winning and losing side, the barrier on the losing side', () => {
        expect(contractSides(OVER2)).toEqual({ winning: [3, 4, 5, 6, 7, 8, 9], losing: [0, 1, 2] });
        expect(contractSides(UNDER7)).toEqual({ winning: [0, 1, 2, 3, 4, 5, 6], losing: [7, 8, 9] });
    });

    it('finds the catch-up: low winning digits increasing while the losing side is clean', () => {
        const r = readPsychology(goodOver2(), OVER2);
        expect(r.verdict).toBe('WINNING_CATCH_UP');
        expect(r.winning.catchingUp).toEqual(expect.arrayContaining([8, 9]));
        expect(r.losing.increasing).toEqual([]);
        expect(r.losing.starved).toEqual([]);
        expect(r.pass).toBe(true);
        expect(r.veto).toBe(false);
    });

    it('vetoes when the winning side is dull and a losing digit is increasing', () => {
        const hot = board(
            { 0: 88, 1: 88, 2: 80, 3: 90, 4: 90, 5: 90, 6: 90, 7: 90, 8: 47, 9: 47 },
            { 0: 20, 1: 20, 2: 30, 3: 22, 4: 22, 5: 22, 6: 22, 7: 22, 8: 10, 9: 10 }
        );
        const r = readPsychology(hot, OVER2);
        expect(r.losing.increasing).toContain(2);
        expect(r.dull).toBe(true);
        expect(r.verdict).toBe('LOSING_LOADED');
        expect(r.veto).toBe(true);
        const read = readOverUnder('R_10', hot, OVER2);
        expect(read?.tier).toBeNull();
        expect(read?.layers.find(l => l.key === 'psychology')?.hard).toBe(true);
    });

    it('vetoes when the winning side is dull and a losing digit is starved, even if it is not increasing yet', () => {
        const starved = board(
            { 0: 90, 1: 64, 2: 90, 3: 92, 4: 92, 5: 92, 6: 92, 7: 92, 8: 48, 9: 48 },
            { 0: 20, 1: 16, 2: 20, 3: 24, 4: 24, 5: 24, 6: 24, 7: 24, 8: 12, 9: 12 }
        );
        const r = readPsychology(starved, OVER2);
        expect(r.losing.starved).toContain(1);
        expect(r.losing.increasing).toEqual([]);
        expect(r.dull).toBe(true);
        expect(r.veto).toBe(true);
    });

    it('does not veto when the winning side is waking up too, but does not call it STRONG either', () => {
        const both = board(
            { 0: 88, 1: 88, 2: 80, 3: 80, 4: 80, 5: 80, 6: 80, 7: 80, 8: 72, 9: 72 },
            { 0: 20, 1: 20, 2: 30, 3: 16, 4: 16, 5: 16, 6: 16, 7: 16, 8: 25, 9: 25 }
        );
        const r = readPsychology(both, OVER2);
        expect(r.verdict).toBe('CONTESTED');
        expect(r.veto).toBe(false);
        expect(r.pass).toBe(false);
    });

    it('works the same way for Under on the mirrored board', () => {
        const r = readPsychology(
            goodOver2().map(d => 9 - d),
            UNDER7
        );
        expect(r.verdict).toBe('WINNING_CATCH_UP');
        expect(r.winning.catchingUp).toEqual(expect.arrayContaining([0, 1]));
    });

    it('puts the barrier and psychology layers on a signal and keeps them out of the TURNING_UP relaxation', () => {
        const read = readOverUnder('R_10', goodOver2(), OVER2);
        const barrier = read?.layers.find(l => l.key === 'barrier');
        const psychology = read?.layers.find(l => l.key === 'psychology');
        expect(barrier?.ok).toBe(true);
        expect(psychology?.ok).toBe(true);
        expect(barrier?.required).toBe(true);
        expect(psychology?.required).toBe(true);
        expect(read?.barrierRead.pass).toBe(true);
        expect(read?.psychology.verdict).toBe('WINNING_CATCH_UP');
    });
});
