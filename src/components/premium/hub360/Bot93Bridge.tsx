// Bot 93 Gate: app-wide bridge (mounted once in the premium shell).
//
// 1. Keeps the Bot 93 market monitor running on every tab, not only while Signal Tools is open.
// 2. Saves its state when the page is hidden or closed.
// 3. Loads Bot 93 into the Bot Builder when the Gate asks for it. It never starts a bot and never buys anything.
import { useEffect } from 'react';
import { fetchFreeBotById, loadBotXmlIntoBuilder } from '../pages/FreeBotsPage';
import { bot93Monitor } from './bot93-monitor';

export const LOAD_BOT93_EVENT = 'apex:load-bot93';
const BOT93_ID = 'masika-recovery-watch-bot';

const Bot93Bridge = ({ openBotBuilder }: { openBotBuilder?: () => void }) => {
    useEffect(() => {
        bot93Monitor.start();
        const flush = () => bot93Monitor.flush();
        const onVisibility = () => {
            if (document.visibilityState === 'hidden') flush();
        };
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            window.removeEventListener('pagehide', flush);
            document.removeEventListener('visibilitychange', onVisibility);
            bot93Monitor.stop();
        };
    }, []);

    useEffect(() => {
        const onLoad = async (event: Event) => {
            const done = (event as CustomEvent<{ done?: (error?: string) => void }>).detail?.done;
            try {
                const { bot, xml } = await fetchFreeBotById(BOT93_ID);
                openBotBuilder?.();
                await loadBotXmlIntoBuilder(xml, bot.file);
                done?.();
            } catch (error) {
                done?.(error instanceof Error ? error.message : String(error));
            }
        };
        window.addEventListener(LOAD_BOT93_EVENT, onLoad);
        return () => window.removeEventListener(LOAD_BOT93_EVENT, onLoad);
    }, [openBotBuilder]);

    return null;
};

export default Bot93Bridge;
