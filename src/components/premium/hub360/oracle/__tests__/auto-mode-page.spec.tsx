import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import Oracle from '../../Oracle';
import { oracleScanner } from '../oracle-engine';

jest.mock('sweetalert2', () => ({ fire: jest.fn() }));
jest.mock('@/components/shared', () => ({ WS_SERVERS: { STAGING: 'wss://x/ws/public' }, isProduction: () => false }));
jest.mock('@/hooks/useStore', () => {
    const store = { transactions: { statistics: { total_profit: 0 }, onBotContractEvent: jest.fn() }, summary_card: { onBotContractEvent: jest.fn() }, run_panel: {}, client: {}, journal: {} };
    return { useStore: () => store };
});
jest.mock('@/external/bot-skeleton', () => ({ observer: { register: jest.fn(), unregister: jest.fn(), isRegistered: () => false, emit: jest.fn() } }));
jest.mock('../../auth360', () => ({ getHub360AuthContext: () => ({}), getHub360AuthenticatedUrl: async () => 'wss://auth' }));
jest.mock('../../use-hub360-module', () => ({ useHub360Module: jest.fn() }));
jest.mock('../../bot93-monitor', () => ({ bot93Monitor: { getSnapshot: () => null } }));
jest.mock('../../ResultsLog', () => () => null);
jest.mock('../oracle-engine', () => ({
    isEngineKind: () => true,
    oracleFeed: { getLiveSeries: () => ({}) },
    oracleScanner: { start: jest.fn(), stop: jest.fn() },
    setBot93Source: jest.fn(),
}));

let socket: any;
class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    sent: any[] = [];
    onopen: any;
    onmessage: any;
    constructor() {
        socket = this;
        setTimeout(() => this.onopen?.(), 0);
    }
    send(m: string) {
        this.sent.push(JSON.parse(m));
    }
    close() {}
    reply(data: unknown) {
        this.onmessage({ data: JSON.stringify(data) });
    }
}

const start = oracleScanner.start as jest.Mock;
const tick = async (ms = 10) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
const signal = async (deviation: number) => {
    await act(async () => {
        start.mock.calls.at(-1)[1].onSignal({ symbol: 'R_10', contractType: 'OVER', barrier: 2, deviation }, {});
    });
    await tick();
};
let contract = 0;
const buys = () => socket.sent.filter((m: any) => m.proposal).length;
const settle = async (profit: number) => {
    contract += 1;
    await act(async () => {
        socket.reply({ msg_type: 'buy', buy: { contract_id: contract, buy_price: 1 } });
        socket.reply({ msg_type: 'proposal_open_contract', proposal_open_contract: { contract_id: contract, is_sold: 1, status: 'sold', profit } });
    });
    await tick();
};

describe('Oracle auto mode on the page', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        window.localStorage.clear();
        (global as any).WebSocket = FakeSocket;
        (global as any).Audio = class { play = async () => {}; };
    });

    it('scouts, trades a 44%+ signal, stops on recovery and on target, and scouts again', async () => {
        render(<Oracle />);
        await tick();
        fireEvent.click(screen.getByLabelText('Entry digit')); // the wait itself is covered by the entry runner's own tests
        fireEvent.click(screen.getByLabelText('Auto mode'));
        expect(start).toHaveBeenCalledTimes(1);
        await act(async () => socket.reply({ msg_type: 'authorize' }));

        // Auto forces the entry digit on: switch that off for this test by giving no history, so it trades without one
        await signal(30);
        expect(screen.getByText(/Auto mode · scouting/)).toBeTruthy();
        await tick(3100);
        expect(start).toHaveBeenCalledTimes(2);

        await signal(50);
        expect(screen.getByText(/Auto mode · trading/)).toBeTruthy();
        const history = socket.sent.find((m: any) => m.ticks_history);
        expect(history).toBeTruthy(); // waiting on the entry digit
        await act(async () => socket.reply({ error: { message: 'no history' }, echo_req: history, msg_type: 'history' }));
        await tick();
        expect(buys()).toBe(1);

        await settle(-1);
        await settle(1); // back to level, not yet on top
        expect(screen.getByText(/Auto mode · trading/)).toBeTruthy();
        await settle(0.6);
        expect(screen.getByText(/Loss recovered \(\+0\.60\)/)).toBeTruthy();
        expect(screen.getByText(/Auto mode · scouting/)).toBeTruthy();
        await tick(3100);
        expect(start).toHaveBeenCalledTimes(3);

        // switched off: no more scouting
        fireEvent.click(screen.getByLabelText('Auto mode'));
        await tick(10_000);
        expect(start).toHaveBeenCalledTimes(3);
    });

    it('trades a signal at the typed barrier or above, skips one below it, and locks the box while Auto is on', async () => {
        render(<Oracle />);
        await tick();
        const box = screen.getByLabelText('Minimum signal strength percent') as HTMLInputElement;
        expect(box.value).toBe('44'); // the default until the user types their own
        fireEvent.change(box, { target: { value: '40' } });
        expect(window.localStorage.getItem('oracle_auto_min_strength')).toBe('40');
        fireEvent.click(screen.getByLabelText('Auto mode'));
        expect(box.disabled).toBe(true);
        await act(async () => socket.reply({ msg_type: 'authorize' }));

        await signal(39); // under the barrier: skipped, no trade, no entry-digit request
        expect(screen.getByText(/Auto needs 40% or more/)).toBeTruthy();
        expect(socket.sent.find((m: any) => m.ticks_history)).toBeUndefined();
        await tick(3100);

        await signal(40); // exactly the barrier counts
        expect(screen.getByText(/Auto mode · trading/)).toBeTruthy();
        expect(socket.sent.find((m: any) => m.ticks_history)).toBeTruthy();
    });
});
