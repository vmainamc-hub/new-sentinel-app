import TicksService from '../ticks_service';
import { api_base } from '../api-base';

jest.mock('../api-base', () => ({
    api_base: { api: null, is_running: true, pip_sizes: {}, pushSubscription: jest.fn(), toggleRunButton: jest.fn() },
}));

/** A stand-in for Deriv: one tick stream per market per socket, a second subscribe is refused. */
const fakeApi = () => {
    const streaming = new Set();
    const sent = [];
    return {
        sent,
        streaming,
        onMessage: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
        forgetAll: () => {
            streaming.clear();
            return Promise.resolve();
        },
        send: request => {
            sent.push(request);
            if (request.subscribe && streaming.has(request.ticks_history)) {
                return Promise.reject({ error: { code: 'AlreadySubscribed' }, msg_type: 'ticks_history' });
            }
            if (request.subscribe) streaming.add(request.ticks_history);
            return Promise.resolve({ history: { times: [1, 2], prices: [1.1, 1.2] } });
        },
    };
};

describe('TicksService with a bot that switches markets', () => {
    let api;
    beforeEach(() => {
        api = fakeApi();
        api_base.api = api;
    });

    it('asks each market for its history once, however often the bot switches back', async () => {
        const service = new TicksService();
        for (const symbol of ['R_10', 'R_25', 'R_10', 'R_25', 'R_10']) {
            await service.request({ symbol });
        }
        expect(api.sent.map(r => r.ticks_history)).toEqual(['R_10', 'R_25']);
    });

    it('takes the history without subscribing when the market is already streaming, instead of retrying', async () => {
        api.streaming.add('R_50');
        const service = new TicksService();
        const ticks = await service.request({ symbol: 'R_50' });
        expect(ticks).toHaveLength(2);
        expect(api.sent.map(r => r.subscribe)).toEqual([1, undefined]);
    });

    it('subscribes again after the streams are dropped', async () => {
        const service = new TicksService();
        await service.request({ symbol: 'R_10' });
        await service.unsubscribeFromTicksService();
        await service.request({ symbol: 'R_10' });
        expect(api.streaming.has('R_10')).toBe(true);
    });
});
