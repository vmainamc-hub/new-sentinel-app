import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { observer } from 'mobx-react-lite';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { generateOAuthURL } from '@/components/shared';
import { DBOT_TABS } from '@/constants/bot-contents';
import { useApiBase } from '@/hooks/useApiBase';
import { useStore } from '@/hooks/useStore';
import AutoTradesPage from '@/pages/auto-trades/auto-trades';
import TradingViewPage from '@/pages/tradingview';
import { OAuthTokenExchangeService } from '@/services/oauth-token-exchange.service';
import AiHubTabs from './AiHubTabs';
import BottomStatusBar from './BottomStatusBar';
import { getTemplateDomain } from './domain-brand';
import GlobalAIScannerV2 from './GlobalAIScannerV2';
import GlobalContractBridge from './GlobalContractBridge';
import GlobalQuickTrade from './GlobalQuickTrade';
import Hub360Host from './hub360/Hub360Host';
import LandingPage from './LandingPage';
import PremiumHeader from './PremiumHeader';
import PremiumLoader from './PremiumLoader';
import AIBotsPage from './pages/AIBotsPage';
import AnalysisToolsPage from './pages/AnalysisToolsPage';
import BatchTraderPage from './pages/BatchTraderPage';
import BulkTraderPage from './pages/BulkTraderPage';
import CalculatorPage from './pages/CalculatorPage';
import DigitsAnalysisPage from './pages/DigitsAnalysisPage';
import DashboardHome from './pages/DashboardHome';
import FreeBotsPage, { prefetchFreeBots } from './pages/FreeBotsPage';
import {
    AdvancedManualTradingPage,
    AutoTraderPage,
    BotIdeasPage,
    ProAIPage,
    QuickBotPage,
    SignalAIPage,
    SourceAnalysisToolsPage,
} from './pages/ImportedFeaturePages';
import { ChartsPage } from './pages/LiveTradingPages';
import PatCopyTradingPage from './pages/PatCopyTradingPage';
import SpeedBotPage from './pages/SpeedBotPage';
import { getGroupForSection, isCustomizableSection, useSiteCustomization } from './site-customization';
import type { PremiumSection } from './types';
import './premium-base.scss';
import './premium-app.scss';
import './premium-live.scss';
import './premium-imported.scss';
import './premium-imported-library.scss';
import './premium-token-panel.scss';
import './premium-native-bot-builder.scss';
import './premium-account.scss';
import './premium-global-trading.scss';
import './premium-mobile-shell.scss';
import './premium-run-panel-right.scss';
import './premium-run-panel-mobile-history.scss';
import './premium-ai-scanner.scss';
import './premium-ai-scanner-override.scss';
import './premium-batch-trader.scss';
import './premium-speed-bot.scss';
import './premium-ai-scanner-v2.scss';
import './premium-execution-fixes.scss';
import './premium-calculator.scss';
import './premium-wallet.scss';
import './premium-site-theme.scss';
import './apex-theme.scss';
import './apex-pages.scss';
import './apex-bulk.scss';
import './premium-ai-hub.scss';

// Sentinel AI pulls in the whole Sentinel engine, so it loads on demand instead of with the shell.
const SentinelAiPage = lazy(() => import('./sentinel/SentinelAiPage'));
const SentinelAiBridge = lazy(() => import('./sentinel/SentinelAiBridge'));
// Sixfold carries its own simulator and crowd model, so it also loads on demand.
const SixfoldPage = lazy(() => import('./sixfold/SixfoldSimplePage'));
const AiIntelPage = lazy(() => import('./ai-intel/AiIntelPage'));
const QuantIntelPage = lazy(() => import('./quant-intel/QuantIntelPage'));
const AiIntelBridge = lazy(() => import('./ai-intel/AiIntelBridge'));
const Bot93Bridge = lazy(() => import('./hub360/Bot93Bridge'));
// Its runner trades on its own, so the bridge stays mounted on every tab (Run Panel hand-off, Stop sync, session-drop stop).
const SixfoldBridge = lazy(() => import('./sixfold/sixfold-bridge'));
// Sixfold is the fused tool (it absorbed Vanguard): it watches every market (Volatility, 1s Volatility and Jump indices).
const DTraderPage = lazy(() => import('./dtrader/DTraderPage'));
const TwinTraderPage = lazy(() => import('./twin-trader/TwinTraderPage'));
const SignalsPage = lazy(() => import('./signals/SignalsPage'));
const TwinTraderBridge = lazy(() => import('./twin-trader/twin-trader-bridge'));
// Manual Trader: Deriv's own DTrader frontend, built from the db-traders repo and served from /dtrader-app/ in an iframe.
const ManualTraderPage = lazy(() => import('./manual-trader/ManualTraderPage'));

const validSections: PremiumSection[] = [
    'dashboard', 'bot_ideas', 'quick_bot', 'bot_builder', 'free_bots', 'signal_ai', 'auto_trader', 'sentinel_ai',
    'manual_trading', 'manual_trader', 'bulk_trader', 'batch_trader', 'copy_trading', 'speedbot', 'calculator', 'pro_ai', 'analysis_tools',
    'analysis_hub', 'charts', 'tradingview', 'dtrader', 'ai_bots', 'digits_analysis', 'quant_intel', 'sixfold', 'ai_intel', 'twin_trader', 'sentinel_signals',
    'overlord', 'elite_prime', 'signal_tools',
];

const sectionFromHash = (hash: string): PremiumSection => {
    const raw = hash.replace(/^#\/?/, '').split('?')[0];
    // Signal Zone was merged into Sentinel AI: old links and bookmarks land there.
    // The 360 sites call the Signal Tools page #signals. Vanguard was fused into Sixfold: old links land there.
    const value = (raw === 'signal_zone' ? 'sentinel_ai' : raw === 'signals' ? 'signal_tools' : raw === 'vanguard' ? 'sixfold' : raw) as PremiumSection;
    return validSections.includes(value) ? value : 'dashboard';
};

const isLocalDevelopmentHost = () => ['localhost', '127.0.0.1'].includes(window.location.hostname);

const PremiumLayout = observer(() => {
    const { activeLoginid, isAuthorizing, setIsAuthorizing } = useApiBase();
    const store = useStore();
    const { client, dashboard, run_panel } = store ?? {};
    const location = useLocation();
    const navigate = useNavigate();
    const customization = useSiteCustomization();

    // Apply the saved theme (dark by default) to the document so Deriv components follow it.
    useEffect(() => {
        const dark = window.localStorage.getItem('theme') !== 'light';
        document.body.classList.toggle('theme--dark', dark);
        document.body.classList.toggle('theme--light', !dark);
    }, []);
    const [section, setSection] = useState<PremiumSection>(() => sectionFromHash(location.hash));
    const [, setAuthProbe] = useState(0);
    const hasBootstrappedSession = useRef(false);

    const params = new URLSearchParams(window.location.search);
    const isOAuthCallback = Boolean(params.get('code') && params.get('state'));
    const hasStoredAuth = OAuthTokenExchangeService.isAuthenticated();
    const runtimeAuthenticated = Boolean(activeLoginid || client?.is_logged_in);
    const isAuthenticated = Boolean(runtimeAuthenticated || hasStoredAuth || isLocalDevelopmentHost());

    useEffect(() => { document.title = getTemplateDomain(); }, []);
    // Load the Free Bots list now so it is already in memory when the tab is opened later.
    useEffect(() => { prefetchFreeBots(); }, []);

    useEffect(() => {
        setSection(sectionFromHash(location.hash));
    }, [location.hash]);

    useEffect(() => {
        if (hasBootstrappedSession.current || isOAuthCallback || !hasStoredAuth || runtimeAuthenticated) return;
        hasBootstrappedSession.current = true;
        setIsAuthorizing(true);

        void OAuthTokenExchangeService.restoreSession()
            .then(restored => {
                if (!restored) {
                    hasBootstrappedSession.current = false;
                    setAuthProbe(value => value + 1);
                }
            })
            .catch(error => {
                hasBootstrappedSession.current = false;
                console.error('Failed to restore authenticated Deriv session:', error);
                setAuthProbe(value => value + 1);
            })
            .finally(() => setIsAuthorizing(false));
    }, [hasStoredAuth, isOAuthCallback, runtimeAuthenticated, setIsAuthorizing]);

    useEffect(() => {
        if ((!isOAuthCallback && !isAuthorizing) || runtimeAuthenticated) return;
        const timer = window.setInterval(() => setAuthProbe(value => value + 1), 500);
        return () => window.clearInterval(timer);
    }, [runtimeAuthenticated, isOAuthCallback, isAuthorizing]);

    const activateNativeBotBuilder = useCallback(() => {
        dashboard?.setActiveTab(DBOT_TABS.BOT_BUILDER);
    }, [dashboard]);

    useEffect(() => {
        if (!isAuthenticated || section !== 'bot_builder') return;

        activateNativeBotBuilder();
        const frame = window.requestAnimationFrame(activateNativeBotBuilder);
        const retry = window.setTimeout(activateNativeBotBuilder, 120);
        const resize = window.setTimeout(() => window.dispatchEvent(new Event('resize')), 220);

        return () => {
            window.cancelAnimationFrame(frame);
            window.clearTimeout(retry);
            window.clearTimeout(resize);
        };
    }, [activateNativeBotBuilder, isAuthenticated, section]);

    useEffect(() => {
        if (!isAuthenticated) return;
        if (section === 'auto_trader') dashboard?.setActiveTab(DBOT_TABS.AUTO_TRADES);
        if (section === 'sentinel_ai') dashboard?.setActiveTab(DBOT_TABS.SENTINEL_AI);
        if (section === 'manual_trading') dashboard?.setActiveTab(DBOT_TABS.MANUAL_TRADING);
    }, [dashboard, isAuthenticated, section]);

    const startOAuth = useCallback(async (prompt?: string) => {
        try {
            setIsAuthorizing(true);
            const url = await generateOAuthURL(prompt);
            if (url) window.location.replace(url);
            else setIsAuthorizing(false);
        } catch (error) {
            console.error('OAuth redirect failed:', error);
            setIsAuthorizing(false);
        }
    }, [setIsAuthorizing]);

    const changeSection = useCallback((requested: PremiumSection) => {
        const next = isCustomizableSection(requested) && !customization.navigation.includes(requested)
            ? 'dashboard'
            : requested;

        setSection(next);
        navigate(
            {
                pathname: location.pathname,
                search: location.search,
                hash: `#${next}`,
            },
            { replace: true }
        );

        if (next === 'bot_builder') activateNativeBotBuilder();
    }, [activateNativeBotBuilder, customization.navigation, location.pathname, location.search, navigate]);

    useEffect(() => {
        if (!customization.loaded) return;
        if (isCustomizableSection(section) && !customization.navigation.includes(section)) {
            changeSection('dashboard');
        }
    }, [changeSection, customization.loaded, customization.navigation, section]);

    if (!runtimeAuthenticated && (isOAuthCallback || isAuthorizing || hasStoredAuth)) return <PremiumLoader />;
    if (!isAuthenticated) return <LandingPage onLogin={() => startOAuth()} onSignup={() => startOAuth('registration')} busy={isAuthorizing} />;

    const openBotBuilder = () => changeSection('bot_builder');
    const renderSection = () => {
        switch (section) {
            case 'dashboard': return <DashboardHome openBotBuilder={openBotBuilder} openSection={changeSection} />;
            case 'bot_ideas': return <BotIdeasPage openBotBuilder={openBotBuilder} />;
            case 'quick_bot': return <QuickBotPage openBotBuilder={openBotBuilder} openSection={changeSection} />;
            case 'bot_builder': return null;
            case 'free_bots': return <FreeBotsPage openBotBuilder={openBotBuilder} />;
            case 'signal_ai': return <SignalAIPage />;
            case 'auto_trader': return <AutoTradesPage />;
            case 'sentinel_ai': return <Suspense fallback={<PremiumLoader />}><SentinelAiPage /></Suspense>;
            // The nav's "DTrader" tab. The previous page (src/pages/manual-trading) is left in the repo, unused, so it can be restored.
            case 'manual_trading': return <Suspense fallback={<PremiumLoader />}><DTraderPage /></Suspense>;
            case 'manual_trader': return <Suspense fallback={<PremiumLoader />}><ManualTraderPage /></Suspense>;
            case 'bulk_trader': return <BulkTraderPage />;
            case 'batch_trader': return <BatchTraderPage />;
            case 'copy_trading': return <PatCopyTradingPage />;
            case 'speedbot': return <SpeedBotPage />;
            case 'calculator': return <CalculatorPage />;
            case 'pro_ai': return <ProAIPage />;
            case 'analysis_tools': return <AnalysisToolsPage />;
            case 'analysis_hub': return <SourceAnalysisToolsPage />;
            case 'charts': return <ChartsPage />;
            case 'tradingview': return <TradingViewPage />;
            case 'dtrader': return <Suspense fallback={<PremiumLoader />}><DTraderPage /></Suspense>;
            case 'ai_bots': return <AIBotsPage />;
            case 'digits_analysis': return <DigitsAnalysisPage openBotBuilder={openBotBuilder} />;
            case 'quant_intel': return <Suspense fallback={<PremiumLoader />}><QuantIntelPage /></Suspense>;
            case 'sixfold': return <Suspense fallback={<PremiumLoader />}><SixfoldPage /></Suspense>;
            case 'twin_trader': return <Suspense fallback={<PremiumLoader />}><TwinTraderPage /></Suspense>;
            case 'sentinel_signals': return <Suspense fallback={<PremiumLoader />}><SignalsPage openBotBuilder={openBotBuilder} /></Suspense>;
            case 'ai_intel': return <Suspense fallback={<PremiumLoader />}><AiIntelPage /></Suspense>;
            // Overlord Pro, Elite Prime and Signal Tools stay mounted once opened (see Hub360Host), so they are not rendered here.
            case 'overlord':
            case 'elite_prime':
            case 'signal_tools': return null;
            default: return null;
        }
    };

    const isBotBuilder = section === 'bot_builder';
    const hubGroup = getGroupForSection(section, customization.navigation);
    const isRunPanelOpen = Boolean(run_panel?.is_drawer_open);
    const themeStyle = {
        '--site-primary': customization.colors.primary,
        '--site-secondary': customization.colors.secondary,
        '--site-nav-background': customization.colors.nav_background,
        '--site-nav-text': customization.colors.nav_text,
        '--site-header-background': customization.colors.header_background,
    } as CSSProperties;

    return <div
        className={`prodb-premium-shell ${isBotBuilder ? 'prodb-premium-shell--builder' : ''} ${isRunPanelOpen ? 'prodb-premium-shell--run-open' : ''}`}
        style={themeStyle}
    >
        <GlobalContractBridge />
        <Suspense fallback={null}><SentinelAiBridge /></Suspense>
        <Suspense fallback={null}><SixfoldBridge /></Suspense>
        <Suspense fallback={null}><TwinTraderBridge /></Suspense>
        <Suspense fallback={null}><AiIntelBridge /></Suspense>
        <Suspense fallback={null}><Bot93Bridge openBotBuilder={openBotBuilder} /></Suspense>
        <PremiumHeader active={section} navigation={customization.navigation} onChange={changeSection} />
        <main className='prodb-premium-content'>
            {hubGroup && (
                <AiHubTabs label={hubGroup.group.label} members={hubGroup.members} active={section} onChange={changeSection} />
            )}
            {!isBotBuilder && renderSection()}
            <Hub360Host section={section} />
            <div className={`prodb-bot-builder-host ${isBotBuilder ? 'is-active' : 'is-hidden'}`} data-premium-builder-active={isBotBuilder ? 'true' : 'false'}>
                <Outlet />
            </div>
        </main>
        <GlobalAIScannerV2 openBotBuilder={openBotBuilder} />
        <GlobalQuickTrade hidden={isBotBuilder} />
        <BottomStatusBar botBuilderActive={isBotBuilder} onOpenBotBuilder={openBotBuilder} />
    </div>;
});

export default PremiumLayout;
