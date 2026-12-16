import { readEdgeDigits } from '../edge-digits';
import { readOverUnder } from '../over-under';

/** A block of `n` ticks holding exactly the given count of each listed digit, the rest spread over 2-7, evenly mixed. */
const block = (n: number, counts: Record<number, number>): number[] => {
    const pool: number[] = [];
    for (const [d, c] of Object.entries(counts)) for (let i = 0; i < c; i += 1) pool.push(Number(d));
    for (let i = 0; pool.length < n; i += 1) pool.push(2 + (i % 6));
    // a stride coprime with n mixes the block without randomness
    return pool.map((_, i) => pool[(i * 7) % n]);
};

/** 1,000 ticks: 800 older then 200 recent. */
const board = (older: Record<number, number>, recent: Record<number, number>) => [
    ...block(800, older),
    ...block(200, recent),
];

/** 0 and 1 above 10.3% and cooling, 8 and 9 under it and building. */
const overBoard = () => board({ 0: 96, 1: 96, 8: 64, 9: 64 }, { 0: 18, 1: 20, 8: 21, 9: 22 });

describe('Oracle edge digits', () => {
    it('passes Over when 0 and 1 are calm and 8 and 9 are active', () => {
        const r = readEdgeDigits(overBoard(), 'OVER');
        expect(r.digits.map(d => [d.digit, d.role])).toEqual([
            [0, 'CALM'],
            [1, 'CALM'],
            [8, 'ACTIVE'],
            [9, 'ACTIVE'],
        ]);
        expect(r.pass).toBe(true);
        expect(r.heating).toBe(false);
    });

    it('passes Under on the mirrored board and not on the Over one', () => {
        expect(
            readEdgeDigits(
                overBoard().map(d => 9 - d),
                'UNDER'
            ).pass
        ).toBe(true);
        expect(readEdgeDigits(overBoard(), 'UNDER').pass).toBe(false);
    });

    it('needs a calm digit above 10.3%, not at it', () => {
        const r = readEdgeDigits(board({ 0: 85, 1: 96, 8: 64, 9: 64 }, { 0: 18, 1: 20, 8: 21, 9: 22 }), 'OVER');
        expect(r.digits[0].pct).toBeCloseTo(10.3);
        expect(r.digits[0].shareOk).toBe(false);
        expect(r.pass).toBe(false);
    });

    it('vetoes the contract when a calm digit is increasing', () => {
        const hot = board({ 0: 80, 1: 96, 8: 64, 9: 64 }, { 0: 34, 1: 20, 8: 21, 9: 22 });
        expect(readEdgeDigits(hot, 'OVER').heating).toBe(true);
        const read = readOverUnder('R_10', hot, { side: 'OVER', param: 2 });
        expect(read?.tier).toBeNull();
        expect(read?.layers.find(l => l.key === 'edge')?.hard).toBe(true);
    });

    it('keeps a contract from STRONG when the active digits are not increasing', () => {
        const flat = board({ 0: 96, 1: 96, 8: 64, 9: 64 }, { 0: 18, 1: 20, 8: 16, 9: 16 });
        const read = readOverUnder('R_10', flat, { side: 'OVER', param: 2 });
        expect(read?.edge.pass).toBe(false);
        expect(read?.tier).not.toBe('STRONG');
    });
});
