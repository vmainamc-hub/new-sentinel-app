import { observer as globalObserver } from '../../../utils/observer';
import { createDetails } from '../utils/helpers';

const getBotInterface = tradeEngine => {
    const getDetail = i => createDetails(tradeEngine.data.contract)[i];

    return {
        init: (...args) => tradeEngine.init(...args),
        start: (...args) => tradeEngine.start(...args),
        stop: (...args) => tradeEngine.stop(...args),
        purchase: contract_type => tradeEngine.purchase(contract_type),
        purchasePair: () => tradeEngine.purchasePair(),
        getPairWins: () => tradeEngine.getPairWins(),
        changeSymbol: async symbol => {
            if (!symbol || symbol === 'disable') return tradeEngine.symbol;

            await tradeEngine.watchTicks(symbol);

            if (tradeEngine.options) {
                tradeEngine.options = { ...tradeEngine.options, symbol };
            }
            if (tradeEngine.tradeOptions) {
                tradeEngine.tradeOptions = { ...tradeEngine.tradeOptions, symbol };
            }
            if (Array.isArray(tradeEngine.initArgs) && tradeEngine.initArgs.length >= 2) {
                tradeEngine.initArgs = [
                    tradeEngine.initArgs[0],
                    { ...tradeEngine.initArgs[1], symbol },
                    ...tradeEngine.initArgs.slice(2),
                ];
            }

            return symbol;
        },
        // Multi-market (see trade/MultiMarket.js). watchMarkets is async and registered in interpreter.js.
        watchMarkets: markets => tradeEngine.watchMarkets(markets),
        getMarketTickCount: symbol => tradeEngine.getMarketTickCount(symbol),
        getMarketDigitCount: (symbol, window, skip, digits) =>
            tradeEngine.getMarketDigitCount(symbol, window, skip, digits),
        getMarketDigits: symbol => tradeEngine.getMarketDigits(symbol),
        countByTrades: () => tradeEngine.countByTrades(),
        isMarketCleared: symbol => tradeEngine.isMarketCleared(symbol),
        setTradeMarket: symbol => tradeEngine.setTradeMarket(symbol),
        getAskPrice: contract_type => Number(getProposal(contract_type, tradeEngine).ask_price),
        getPayout: contract_type => Number(getProposal(contract_type, tradeEngine).payout),
        getPurchaseReference: () => tradeEngine.getPurchaseReference(),
        isSellAvailable: () => tradeEngine.isSellAtMarketAvailable(),
        sellAtMarket: () => tradeEngine.sellAtMarket(),
        getSellPrice: () => getSellPrice(tradeEngine),
        isResult: result => getDetail(10) === result,
        isTradeAgain: result => globalObserver.emit('bot.trade_again', result),
        readDetails: i => getDetail(i - 1),
        setVirtualHook: settings => tradeEngine.setVirtualHook(settings),
        isVirtualResult: () => Boolean(tradeEngine.vhIsVirtualResult?.()),
    };
};

const getProposal = (contract_type, tradeEngine) => {
    return tradeEngine.data.proposals.find(
        proposal =>
            proposal.contract_type === contract_type &&
            proposal.purchase_reference === tradeEngine.getPurchaseReference()
    );
};

const getSellPrice = tradeEngine => {
    return tradeEngine.getSellPrice();
};

export default getBotInterface;
