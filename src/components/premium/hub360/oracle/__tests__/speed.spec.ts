import { ORACLE_CONTRACTS, OU_CONTRACTS, readLossRisk, readOverUnder, scanOverUnder } from '../over-under';
import { readSpeed, SPEED_MIN_TICKS, SPEED_WINDOWS } from '../speed';

// Over 2 loses on 0, 1, 2 (fair 30%) and wins on 3-9 (fair 70%).
const over2 = { side: 'OVER' as const, param: 2 };
const LOSE = [0, 1, 2];
const WIN = [3, 4, 5, 6, 7, 8, 9];

/** A deterministic stream: tick i is a losing digit with probability loseP(i), spread evenly (no randomness). */
const stream = (n: number, loseP: (i: number) => number, lose = LOSE, win = WIN): number[] => {
    let l = 0;
    let w = 0;
    return Array.from({ length: n }, (_, i) => ((i * 0.6180339887498949) % 1 < loseP(i) ? lose[l++ % lose.length] : win[w++ % win.length]));
};

const N = 600;
/** Losing digits sit high (60%) and then fall away over the last 240 ticks to 28%: high level, falling fast. */
const fallingHigh = (n = N) => stream(n, i => (i < n - 240 ? 0.6 : 0.6 - (0.32 * (i - (n - 240))) / 240));
/** The mirror image: losing digits start low (25%) and climb to 55%: low level, rising fast. */
const risingLow = (n = N) => stream(n, i => (i < n - 240 ? 0.25 : 0.25 + (0.3 * (i - (n - 240))) / 240));
/** Losing digits at 50% and not moving: high level, flat. */
const flatHigh = (n = N) => stream(n, () => 0.5);
/** Losing digits at 20% and not moving: LOW level, flat. */
const flatLow = (n = N) => stream(n, () => 0.2);

describe('Oracle speed of change', () => {
    it('needs ticks before it reads anything', () => {
        const r = readSpeed(flatLow(SPEED_MIN_TICKS - 1), over2);
        expect(r.measurable).toBe(false);
        expect(r.verdict).toBe('FLAT');
        expect(r.score).toBe(50);
    });

    it('reads every window for both groups', () => {
        const r = readSpeed(fallingHigh(), over2);
        expect(r.measurable).toBe(true);
        expect(r.winning.windows).toHaveLength(SPEED_WINDOWS.length);
        expect(r.losing.windows).toHaveLength(SPEED_WINDOWS.length);
        expect(r.winning.digits).toEqual(WIN);
        expect(r.losing.digits).toEqual(LOSE);
    });

    it('losing digits high but FALLING while winners rise reads TURNING_UP, whatever the level', () => {
        const r = readSpeed(fallingHigh(), over2);
        expect(r.losing.trend).toBe('FALLING');
        expect(r.winning.trend).toBe('RISING');
        expect(r.verdict).toBe('TURNING_UP');
        expect(r.score).toBeGreaterThan(70);
        // the level is still high: that is exactly the market the operator does not mind
        expect(r.losing.sharePct).toBeGreaterThan(30);
    });

    it('losing digits low but RISING while winners fall reads TURNING_DOWN', () => {
        const r = readSpeed(risingLow(), over2);
        expect(r.losing.trend).toBe('RISING');
        expect(r.winning.trend).toBe('FALLING');
        expect(r.verdict).toBe('TURNING_DOWN');
        expect(r.score).toBeLessThan(30);
    });

    it('a market that is not moving is FLAT at 50, high level or low', () => {
        for (const series of [flatHigh(), flatLow()]) {
            const r = readSpeed(series, over2);
            expect(r.verdict).toBe('FLAT');
            expect(r.score).toBeGreaterThan(40);
            expect(r.score).toBeLessThan(60);
        }
    });

    it('speed outranks level: a falling-high market scores above a flat-low one', () => {
        expect(readSpeed(fallingHigh(), over2).score).toBeGreaterThan(readSpeed(flatLow(), over2).score);
        expect(readSpeed(flatLow(), over2).score).toBeGreaterThan(readSpeed(risingLow(), over2).score);
    });

    it('names the digit moving fastest on each side', () => {
        // digit 5 (a winner) is climbing and digit 2 (a loser) is climbing, the rest steady
        const series: number[] = [];
        for (let i = 0; i < 600; i += 1) {
            const late = Math.max(0, (i - 360) / 240);
            const r = (i * 0.6180339887498949) % 1;
            if (r < 0.1 + 0.12 * late) series.push(5);
            else if (r < 0.2 + 0.12 * late + 0.06 * late) series.push(2);
            else series.push([0, 1, 3, 4, 6, 7, 8, 9][i % 8]);
        }
        const s = readSpeed(series, over2);
        expect(s.fastestWinner?.digit).toBe(5);
        expect(s.fastestWinner?.deltaPp).toBeGreaterThan(0);
        expect(s.detail).toContain('fastest winner 5');
    });
});

describe('Oracle losing-digit risk is judged by direction first', () => {
    it('high but falling is not HIGH (it used to be a hard veto)', () => {
        const r = readLossRisk(fallingHigh(), over2);
        expect(r.trend).toBe('FALLING');
        expect(r.level).not.toBe('HIGH');
        const read = readOverUnder('A', fallingHigh(), over2);
        expect(read?.layers.find(l => l.key === 'risk')?.hard).toBe(false);
    });

    it('the same high level standing still stays HIGH', () => {
        expect(readLossRisk(flatHigh(), over2).level).toBe('HIGH');
    });

    it('low but climbing fast is flagged HIGH and vetoed', () => {
        const r = readLossRisk(risingLow(), over2);
        expect(r.trend).toBe('RISING');
        expect(r.level).toBe('HIGH');
        const read = readOverUnder('A', risingLow(), over2);
        expect(read?.vetoed).toBe(true);
        expect(read?.tier).toBeNull();
    });
});

describe('Oracle speed layer', () => {
    it('adds a Speed layer and a Bars layer to every contract', () => {
        const reads = scanOverUnder({ A: flatLow(1000) }, ['A']);
        expect(reads).toHaveLength(ORACLE_CONTRACTS.length);
        for (const r of reads) {
            const keys = r.layers.map(l => l.key);
            expect(keys).toContain('speed');
            expect(keys).toContain('bars');
            expect(r.speed.measurable).toBe(true);
        }
    });

    it('Speed carries the biggest weight, more than the level layers together', () => {
        const read = readOverUnder('A', flatLow(), over2);
        const w = (k: string) => read?.layers.find(l => l.key === k)?.weight ?? 0;
        const level = ['pulse', 'kalman', 'losing', 'multi', 'meter'].reduce((t, k) => t + w(k), 0);
        expect(w('speed')).toBeGreaterThan(level);
        for (const l of read?.layers ?? []) expect(w('speed')).toBeGreaterThanOrEqual(l.weight);
    });

    it('is a hard veto when the winning side is falling and the losing side climbing', () => {
        const read = readOverUnder('A', risingLow(), over2);
        const speed = read?.layers.find(l => l.key === 'speed');
        expect(speed?.hard).toBe(true);
        expect(speed?.ok).toBe(false);
    });

    it('does not shut a TURNING_UP market out for the level it is leaving', () => {
        const read = readOverUnder('A', fallingHigh(), over2);
        expect(read?.speed.verdict).toBe('TURNING_UP');
        for (const k of ['pulse', 'kalman', 'losing', 'multi', 'meter']) {
            const l = read?.layers.find(x => x.key === k);
            expect(l?.hard).toBe(false);
            expect(l?.required).toBe(false);
        }
        const speed = read?.layers.find(l => l.key === 'speed');
        expect(speed?.ok).toBe(true);
    });

    it('a TURNING_UP market scores above the same contract standing still at a low level', () => {
        const up = readOverUnder('A', fallingHigh(), over2);
        const still = readOverUnder('A', flatLow(), over2);
        expect(up?.layers.find(l => l.key === 'speed')?.score).toBeGreaterThan(still?.layers.find(l => l.key === 'speed')?.score ?? 100);
    });
});

describe('Oracle bar rule (borrowed from Overlord)', () => {
    /** 1000 ticks with every digit at 10% except `red`, which is held to 5% and `green`, which takes the surplus. */
    const barSeries = (green: number, red: number): number[] => {
        const counts = Array(10).fill(100);
        counts[red] -= 50;
        counts[green] += 50;
        const out: number[] = [];
        counts.forEach((n, d) => out.push(...Array(n).fill(d)));
        // interleave deterministically so no stretch of the stream is all one digit
        return out.map((_, i) => out[(i * 7) % out.length]);
    };

    it('Over: the red bar sitting on digit 1 is a hard veto', () => {
        const read = readOverUnder('A', barSeries(4, 1), { side: 'OVER', param: 3 });
        const bars = read?.layers.find(l => l.key === 'bars');
        expect(bars?.hard).toBe(true);
        expect(bars?.ok).toBe(false);
        expect(read?.vetoed).toBe(true);
        expect(read?.tier).toBeNull();
    });

    it('Under: the red bar sitting on digit 8 is a hard veto', () => {
        const read = readOverUnder('A', barSeries(3, 8), { side: 'UNDER', param: 6 });
        const bars = read?.layers.find(l => l.key === 'bars');
        expect(bars?.hard).toBe(true);
        expect(read?.vetoed).toBe(true);
    });

    it('Over: green bar even and red bar odd (not 1) passes', () => {
        const bars = readOverUnder('A', barSeries(4, 7), { side: 'OVER', param: 3 })?.layers.find(l => l.key === 'bars');
        expect(bars?.ok).toBe(true);
        expect(bars?.hard).toBe(false);
        expect(bars?.score).toBe(100);
    });

    it('Under: green bar odd and red bar even (not 8) passes', () => {
        const bars = readOverUnder('A', barSeries(3, 2), { side: 'UNDER', param: 6 })?.layers.find(l => l.key === 'bars');
        expect(bars?.ok).toBe(true);
        expect(bars?.score).toBe(100);
    });

    it('wrong parity fails the check without vetoing', () => {
        const bars = readOverUnder('A', barSeries(3, 7), { side: 'OVER', param: 3 })?.layers.find(l => l.key === 'bars');
        expect(bars?.ok).toBe(false);
        expect(bars?.hard).toBe(false);
        expect(bars?.required).toBe(true);
    });
});
