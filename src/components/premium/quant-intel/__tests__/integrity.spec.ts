import * as fs from 'fs';
import * as path from 'path';
import { assessIntegrity, decimalsFromPip, lastDigitAt } from '../integrity';
import { createMarketState, processLiveTick } from '../quant-engine';
import { mulberry32 } from '../statistics';

describe('digits come from Deriv pip_size', () => {
    it('reads pip_size as a count or a step', () => {
        expect(decimalsFromPip(3)).toBe(3);
        expect(decimalsFromPip(0.001)).toBe(3);
        expect(decimalsFromPip(2)).toBe(2);
        expect(decimalsFromPip(undefined)).toBeNull();
        expect(decimalsFromPip('abc')).toBeNull();
    });
    it('keeps the trailing zero', () => { expect(lastDigitAt(1234.5, 2)).toBe(0); expect(lastDigitAt(1234.567, 3)).toBe(7); });
    it('prefers pip_size over the fallback table (1HZ30V has three decimals)', () => {
        const s = createMarketState('1HZ30V');
        processLiveTick(s, { quote: 100.127, epoch: 10, pip_size: 3, symbol: '1HZ30V' }, 2);
        expect(s.pending.U6?.entryDigit).toBe(7);
        expect(s.fallbackDigitTicks).toBe(0);
        expect(s.tableMismatchTicks).toBe(1);
    });
    it('counts a tick read with the fallback table', () => {
        const s = createMarketState('R_10');
        processLiveTick(s, { quote: 100.127, epoch: 10 }, 3);
        expect(s.fallbackDigitTicks).toBe(1);
    });
});

describe('feed audit', () => {
    it('rejects another symbol and out-of-order ticks, and counts them', () => {
        const s = createMarketState('R_10');
        processLiveTick(s, { quote: 1.001, epoch: 10, symbol: 'R_10', pip_size: 3 }, 3);
        expect(processLiveTick(s, { quote: 1.002, epoch: 12, symbol: 'R_25', pip_size: 3 }, 3).accepted).toBe(false);
        expect(processLiveTick(s, { quote: 1.003, epoch: 8, symbol: 'R_10', pip_size: 3 }, 3).accepted).toBe(false);
        expect(s.wrongSymbolTicks).toBe(1);
        expect(s.outOfOrderTicks).toBe(1);
        const r = assessIntegrity(s, { now: 20_000, lastReceivedAt: 19_000 });
        expect(r.level).toBe('UNTRUSTED');
        expect(r.trusted).toBe(false);
    });
    it('is VERIFIED for a clean fair feed and UNTRUSTED when precision changes mid-stream', () => {
        const rng = mulberry32(5);
        const s = createMarketState('R_100', Array.from({ length: 1000 }, () => Math.floor(rng() * 10)));
        for (let i = 0; i < 50; i += 1) processLiveTick(s, { quote: 100 + Math.floor(rng() * 10) / 100, epoch: 100 + i * 2, symbol: 'R_100', pip_size: 2 }, 2);
        expect(assessIntegrity(s, { now: 1000, lastReceivedAt: 1000 }).level).toBe('VERIFIED');
        processLiveTick(s, { quote: 100.123, epoch: 300, symbol: 'R_100', pip_size: 3 }, 2);
        expect(assessIntegrity(s, { now: 1000, lastReceivedAt: 1000 }).issues.some(i => i.code === 'PIP_CHANGED')).toBe(true);
    });
    it('does not trust a feed whose digits are nowhere near uniform', () => {
        const s = createMarketState('R_10', Array(1500).fill(0));
        processLiveTick(s, { quote: 1.0, epoch: 1, symbol: 'R_10', pip_size: 3 }, 3);
        processLiveTick(s, { quote: 1.0, epoch: 3, symbol: 'R_10', pip_size: 3 }, 3);
        expect(assessIntegrity(s, { now: 0, lastReceivedAt: 0 }).level).toBe('UNTRUSTED');
    });
});

describe('Sixfold Intelligence stays virtual and uses Deriv data only', () => {
    const dir = path.resolve(__dirname, '..');
    const files = fs.readdirSync(dir).filter(f => /\.(ts|tsx)$/.test(f));
    const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    it('never calls a buying, selling or account-moving API', () => {
        for (const f of files) {
            const code = read(f);
            expect(/\bbuy\s*:|\bsell\s*:|PremiumDerivApiService\.(buy|sell|request)\b|transfer_between_accounts|\bapi_base\b|proposal_open_contract/.test(code)).toBe(false);
        }
    });
    it('contains no Math.random or synthetic tick generator', () => {
        for (const f of files) expect(/Math\.random|generateTick/.test(read(f))).toBe(false);
    });
});
