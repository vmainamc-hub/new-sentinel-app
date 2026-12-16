import { mulberry32 } from '../../../sixfold/stats';
import { OracleScanner, pickOverUnder, StabilityTracker, type FeedLike } from '../oracle-engine';
import { readOperatorRules } from '../operator-rules';
import { ORACLE_CONTRACTS, readLossRisk, scanOverUnder } from '../over-under';

const block = (n: number, counts: Record<number, number>): number[] => {
    const pool: number[] = [];
    for (const [d, c] of Object.entries(counts)) for (let i = 0; i < c; i += 1) pool.push(Number(d));
    for (let i = 0; pool.length < n; i += 1) pool.push(2 + (i % 6));
    return pool.map((_, i) => pool[(i * 7) % n]);
};
const board = (older: Record<number, number>, recent: Record<number, number>) => [
    ...block(800, older),
    ...block(200, recent),
];
const good = () => board({ 0: 96, 1: 80, 8: 64, 9: 64 }, { 0: 18, 1: 18, 8: 24, 9: 20 });
const mirror = (xs: number[]) => xs.map(d => 9 - d);

describe('Oracle operator rules', () => {
    it('passes a good Over board and its mirror for Under', () => {
        expect(readOperatorRules(good(), 'OVER').broken).toEqual([]);
        expect(readOperatorRules(mirror(good()), 'UNDER').broken).toEqual([]);
    });

    it('rejects digit 0 under 10.3%', () => {
        const low = board({ 0: 75, 1: 80, 8: 64, 9: 64 }, { 0: 18, 1: 18, 8: 24, 9: 20 });
        expect(readOperatorRules(low, 'OVER').broken.join()).toContain('digit 0 is 9.3%');
        expect(readOperatorRules(mirror(low), 'UNDER').broken.join()).toContain('digit 9 is 9.3%');
    });

    it('rejects digit 1 on the red bar, ties included', () => {
        const red = board({ 0: 96, 1: 50, 8: 64, 9: 50 }, { 0: 18, 1: 14, 8: 24, 9: 14 });
        expect(readOperatorRules(red, 'OVER').broken.join()).toContain('digit 1 has the red bar');
    });

    it('rejects a digit 8 that is not increasing', () => {
        const flat = board({ 0: 96, 1: 80, 8: 80, 9: 64 }, { 0: 18, 1: 18, 8: 16, 9: 20 });
        expect(readOperatorRules(flat, 'OVER').broken.join()).toContain('digit 8 is not increasing');
    });

    it('only trades Over 2, Over 3, Under 6 and Under 7', () => {
        expect(ORACLE_CONTRACTS.map(c => `${c.side}${c.param}`)).toEqual(['OVER2', 'OVER3', 'UNDER6', 'UNDER7']);
    });

    it('never offers a signal that breaks a rule, STRONG or best available', () => {
        const r = mulberry32(21);
        let offered = 0;
        for (let t = 0; t < 40; t += 1) {
            const series: Record<string, number[]> = {};
            for (let m = 0; m < 11; m += 1) series[`M${m}`] = Array.from({ length: 1000 }, () => Math.floor(r() * 10));
            const pick = pickOverUnder(scanOverUnder(series, Object.keys(series)), new StabilityTracker());
            if (!pick) continue;
            offered += 1;
            expect(readOperatorRules(series[pick.symbol], pick.contractType as 'OVER' | 'UNDER').broken).toEqual([]);
        }
        expect(offered).toBeGreaterThan(0);
    });

    it('does not call the losing-digit risk low while a losing digit is under 10%', () => {
        const starved = board({ 0: 96, 1: 56, 8: 64, 9: 64 }, { 0: 16, 1: 12, 8: 24, 9: 20 });
        expect(readLossRisk(starved, { side: 'OVER', param: 2 }, undefined, true).level).not.toBe('LOW');
    });

    it('keeps watching past the assessment until something passes, then gives up', () => {
        jest.useFakeTimers();
        let clock = 0;
        const series = { R_10: Array.from({ length: 1000 }, (_, i) => i % 10) };
        const feed: FeedLike = {
            connect: () => {},
            getStatus: () => 'live',
            getLiveSeries: () => series,
            subscribe: () => () => {},
        };
        const onNone = jest.fn();
        const scanner = new OracleScanner(feed, { minReadyShare: 0, now: () => clock });
        scanner.start('OVER/UNDER', { onSignal: () => {}, onNone });
        clock = 60_000;
        jest.advanceTimersByTime(1000);
        expect(onNone).not.toHaveBeenCalled();
        clock = 180_000;
        jest.advanceTimersByTime(1000);
        expect(onNone).toHaveBeenCalledTimes(1);
        jest.useRealTimers();
    });
});
