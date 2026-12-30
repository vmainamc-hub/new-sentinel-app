// The app-wide Twin Trader runner, wired to the real Deriv helpers and the app-wide all-markets feed.
import { api_base } from '@/external/bot-skeleton';
import { buyContractForUi, streamContractUntilSettled } from '@/utils/trade-purchase';
import { allMarketsFeed } from '../sixfold/all-markets-feed';
import { ALL_SYMBOLS } from '../sixfold/markets';
import { TwinRunner } from './runner';

const SETTINGS_KEY = 'twin-trader.settings.v3';
const V2_SETTINGS_KEY = 'twin-trader.settings.v2';
const V1_SETTINGS_KEY = 'twin-trader.settings.v1';
/** The 18 markets Twin Trader scans (Volatility, 1s Volatility and Jump indices). */
export const TWIN_SYMBOLS = ALL_SYMBOLS.filter(s => s !== '1HZ150V' && s !== '1HZ250V');

export const twinRunner = new TwinRunner({
    feed: allMarketsFeed,
    symbols: TWIN_SYMBOLS,
    buy: ({ parameters, price }) => buyContractForUi({ parameters, price, source: 'Twin Trader' }),
    settle: ({ contractId, fallback, onUpdate, signal }) =>
        streamContractUntilSettled({ contractId, fallback, onUpdate, signal, source: 'Twin Trader' }),
    isAuthorized: () => Boolean((api_base as { is_authorized?: boolean }).is_authorized),
    afterStop: () => {
        const base = api_base as { is_stopping?: boolean; setIsRunning?: (value: boolean) => void };
        base.is_stopping = false;
        base.setIsRunning?.(false);
    },
    now: () => Date.now(),
    random: Math.random,
    load: () => {
        try {
            const read = (key: string) => JSON.parse(window.localStorage.getItem(key) ?? 'null');
            const saved = read(SETTINGS_KEY);
            if (saved) return saved;
            // Stake and limits carry over; how contracts are picked starts from the new default.
            const v2 = read(V2_SETTINGS_KEY);
            const old = v2 ?? read(V1_SETTINGS_KEY);
            if (!old) return null;
            delete old.switching;
            if (!v2) {
                delete old.contracts;
                delete old.analyse;
                delete old.switchWhileRecovering;
            }
            return old;
        } catch {
            return null;
        }
    },
    save: settings => {
        try {
            window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        } catch {
            /* remembering settings is optional */
        }
    },
});

allMarketsFeed.onTick(symbol => twinRunner.onTick(symbol));
// Cheap when idle: it returns early unless a session runs or the page is open.
if (typeof window !== 'undefined') window.setInterval(() => twinRunner.tick(), 500);
