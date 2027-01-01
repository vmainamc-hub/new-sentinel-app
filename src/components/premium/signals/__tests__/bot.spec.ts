import fs from 'fs';
import path from 'path';
import { configureSignalBot, SIGNAL_BOTS } from '../bot';
import { canLoad } from '../model';
import { DEFAULT_FORM, lossesBeforeStop, parseSettings } from '../settings';

const read = (id: string) =>
    fs.readFileSync(path.join(process.cwd(), `public/free-bots/uploads/apex-sentinel/${id}.xml`), 'utf8');

const kid = (e: Element, tag: string, name?: string) =>
    Array.from(e.children).find(c => c.localName === tag && (!name || c.getAttribute('name') === name))!;

/** Runs the bot's own blocks against scripted results, so its stakes, barriers and stops are what the XML does. */
function play(xml: string, wins: boolean[], digit = 5) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const top = Array.from(doc.documentElement.children);
    const vars: Record<string, number> = {};
    const trades: Array<{ type: string; stake: number; barrier: number }> = [];
    let profit = 0;
    let total = 0;
    let again = false;
    let bought = '';
    const field = (b: Element, n: string) => kid(b, 'field', n).textContent!;
    const input = (b: Element, n: string): any => value(kid(kid(b, 'value', n), 'block')); // eslint-disable-line
    const value = (b: Element): any => {
        // eslint-disable-line
        const type = b.getAttribute('type');
        if (type === 'math_number') return Number(field(b, 'NUM'));
        if (type === 'variables_get') return vars[field(b, 'VAR')];
        if (type === 'total_profit') return total;
        if (type === 'read_details') return profit;
        if (type === 'lastDigitList') return [digit];
        if (type === 'lists_getIndex') return input(b, 'VALUE').at(-1);
        if (type === 'text') return field(b, 'TEXT');
        if (type === 'math_round')
            return field(b, 'OP') === 'ROUND' ? Math.round(input(b, 'NUM')) : Math.ceil(input(b, 'NUM') - 1e-9);
        const a = input(b, 'A');
        const c = input(b, 'B');
        const op = field(b, 'OP');
        const ops: Record<string, unknown> = {
            ADD: a + c,
            MINUS: a - c,
            MULTIPLY: a * c,
            DIVIDE: a / c,
            LT: a < c,
            GT: a > c,
            GTE: a >= c,
            EQ: a === c,
            AND: a && c,
            OR: a || c,
        };
        if (!(op in ops)) throw new Error(`unknown ${type} ${op}`);
        return ops[op];
    };
    const run = (b: Element | undefined) => {
        for (let n = b; n; n = kid(n, 'next') && kid(kid(n, 'next'), 'block')) {
            const type = n.getAttribute('type');
            const body = (name: string) => kid(n!, 'statement', name) && kid(kid(n!, 'statement', name), 'block');
            if (type === 'variables_set') vars[field(n, 'VAR')] = input(n, 'VALUE');
            else if (type === 'controls_if') run(body(input(n, 'IF0') ? 'DO0' : 'ELSE'));
            else if (type === 'purchase') bought = field(n, 'PURCHASE_LIST');
            else if (type === 'trade_again') again = true;
            else if (type !== 'text_print') throw new Error(`unknown block ${type}`);
        }
    };
    const section = (type: string, name: string) => {
        const block = top.find(b => b.getAttribute('type') === type)!;
        return kid(kid(block, 'statement', name), 'block');
    };
    run(section('trade_definition', 'INITIALIZATION'));
    for (const won of wins) {
        bought = '';
        run(section('before_purchase', 'BEFOREPURCHASE_STACK'));
        if (!bought) break;
        const stake = vars.Stake;
        trades.push({ type: bought, stake, barrier: vars.Prediction });
        profit = Math.round((won ? stake * 0.6 : -stake) * 100) / 100;
        total = Math.round((total + profit) * 100) / 100;
        again = false;
        run(section('after_purchase', 'AFTERPURCHASE_STACK'));
        if (!again) break;
    }
    return { trades, total, vars };
}

const cases = [
    { side: 'OVER' as const, barrier: 1, type: 'DIGITOVER', recovery: 3 },
    { side: 'UNDER' as const, barrier: 8, type: 'DIGITUNDER', recovery: 6 },
];

describe.each(cases)('$side signal bot', ({ side, barrier, type, recovery }) => {
    const xml = configureSignalBot(read(SIGNAL_BOTS[side][0].id), {
        symbol: '1HZ10V',
        side,
        barrier,
        entryDigit: 5,
        stake: 1,
    });

    it('takes the signal, recovers on the recovery barrier and returns to the signal', () => {
        const { trades, total } = play(xml, [false, false, true, true, true, true]);
        expect(trades.map(t => t.barrier)).toEqual([barrier, recovery, recovery, recovery, recovery, barrier]);
        expect(trades.every(t => t.type === type)).toBe(true);
        expect(trades[0].stake).toBe(1);
        expect(trades[2].stake).toBe(trades[3].stake);
        expect(total).toBeGreaterThan(0);
        expect(xml).toContain('1HZ10V');
    });

    it('never loses more than the stop loss, and stops at take profit', () => {
        const losing = play(xml, Array(30).fill(false));
        expect(losing.total).toBeGreaterThanOrEqual(-10);
        expect(losing.trades.length).toBeLessThan(8);
        const winning = play(xml, Array(30).fill(true));
        expect(winning.total).toBeGreaterThanOrEqual(5);
        expect(winning.trades.length).toBeLessThan(12);
    });

    it('waits for the entry digit', () => {
        expect(play(xml, [true], 4).trades).toHaveLength(0);
    });
});

describe('canLoad', () => {
    const cell = { vetoed: false, direction: 'STRONG' };

    it('loads every state except blocked or vetoed ones', () => {
        (['ready', 'signal', 'forming', 'near', 'watch'] as const).forEach(state =>
            expect(canLoad({ ...cell, state })).toBe(true)
        );
        expect(canLoad({ ...cell, state: 'blocked' })).toBe(false);
        expect(canLoad({ ...cell, state: 'signal', vetoed: true })).toBe(false);
    });

    it('blocks a direction reading of AGAINST and allows the others', () => {
        ['STRONG', 'MODERATE', 'WEAK', null].forEach(direction =>
            expect(canLoad({ ...cell, state: 'watch', direction })).toBe(true)
        );
        expect(canLoad({ ...cell, state: 'ready', direction: 'AGAINST' })).toBe(false);
    });
});

it('keeps an Over 3 signal as Over 3', () => {
    const xml = configureSignalBot(read(SIGNAL_BOTS.OVER[0].id), {
        symbol: 'R_10',
        side: 'OVER',
        barrier: 3,
        entryDigit: null,
        stake: 1,
    });
    expect(play(xml, [true]).trades[0]).toMatchObject({ type: 'DIGITOVER', barrier: 3 });
});

describe.each([
    { side: 'OVER' as const, barrier: 1, type: 'DIGITOVER', other: 'DIGITUNDER', recovery: 6 },
    { side: 'UNDER' as const, barrier: 8, type: 'DIGITUNDER', other: 'DIGITOVER', recovery: 3 },
])('$side signal bot with opposite-side recovery', ({ side, barrier, type, other, recovery }) => {
    const xml = configureSignalBot(read(SIGNAL_BOTS[side][1].id), {
        symbol: 'R_25',
        side,
        barrier,
        entryDigit: 5,
        stake: 1,
    });

    it('recovers on the opposite side, then returns to the signal', () => {
        const { trades, total } = play(xml, [false, false, true, true, true, true]);
        expect(trades.map(t => `${t.type} ${t.barrier}`)).toEqual([
            `${type} ${barrier}`,
            ...Array(4).fill(`${other} ${recovery}`),
            `${type} ${barrier}`,
        ]);
        expect(total).toBeGreaterThan(0);
        expect(play(xml, Array(30).fill(false)).total).toBeGreaterThanOrEqual(-10);
    });
});

describe.each([...SIGNAL_BOTS.OVER, ...SIGNAL_BOTS.UNDER])('bot settings on $id', ({ id }) => {
    const over = id.startsWith('signals-over');
    const settings = { ...parseSettings(DEFAULT_FORM).settings!, stake: 1, takeProfit: 50, stopLoss: 20 };
    const load = (patch: Partial<typeof settings>) =>
        configureSignalBot(read(id), {
            symbol: 'R_10',
            side: over ? 'OVER' : 'UNDER',
            barrier: over ? 2 : 7,
            entryDigit: null,
            ...settings,
            ...patch,
        });
    const stakes = (patch: Partial<typeof settings>, wins: boolean[]) =>
        play(load(patch), wins).trades.map(t => t.stake);

    it('multiplies the stake after each loss and resets once recovered', () => {
        expect(stakes({ recovery: 'multiply', multiplier: 2 }, [false, false, true, true, true, true])).toEqual([
            1, 2, 4, 4, 1, 1,
        ]);
    });

    it('keeps the same stake with recovery off', () => {
        expect(stakes({ recovery: 'off' }, [false, false, false])).toEqual([1, 1, 1]);
    });

    it('splits the loss over the chosen number of wins', () => {
        expect(stakes({ recovery: 'split', splitParts: 1 }, [false, true])).toEqual([1, 1.73]);
    });

    it('stops at the loaded stop loss and take profit, as the panel says it will', () => {
        (['split', 'multiply', 'off'] as const).forEach(recovery => {
            const losing = play(load({ recovery }), Array(60).fill(false));
            expect(losing.total).toBeGreaterThanOrEqual(-20);
            expect(losing.trades).toHaveLength(lossesBeforeStop({ ...settings, recovery }));
        });
        expect(play(load({ takeProfit: 1 }), Array(30).fill(true)).trades).toHaveLength(2);
    });
});

it('refuses settings the bot could not honour', () => {
    const bad = [
        { stake: '0.2' },
        { takeProfit: '0' },
        { stake: '5', stopLoss: '4' },
        { splitParts: '1.5' },
        { recovery: 'multiply' as const, multiplier: '1' },
        { stake: '' },
    ];
    bad.forEach(patch => expect(parseSettings({ ...DEFAULT_FORM, ...patch }).settings).toBeNull());
    expect(parseSettings(DEFAULT_FORM).error).toBe('');
});
