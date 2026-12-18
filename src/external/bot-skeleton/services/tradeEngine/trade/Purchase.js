import { LogTypes } from '../../../constants/messages';
import { api_base } from '../../api/api-base';
import { contractStatus, info, log, notify } from '../utils/broadcast';
import { doUntilDone, getUUID, recoverFromError, tradeOptionToBuy } from '../utils/helpers';
import { purchaseSuccessful } from './state/actions';
import { BEFORE_PURCHASE } from './state/constants';

let delayIndex = 0;
// Returned instead of a buy response when Stop was pressed before the buy request could be sent.
const STOPPED_BEFORE_BUY = Symbol('stopped-before-buy');
let purchase_reference;

// Slow execution mode (bottom bar switch): wait before each purchase. Fast (default) does not wait.
const EXECUTION_SPEED_KEY = 'apex_execution_speed';
const SLOW_DELAY_MS = 2000;
const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
const getExecutionDelay = () => {
    try {
        return typeof window !== 'undefined' && window.localStorage.getItem(EXECUTION_SPEED_KEY) === 'slow'
            ? SLOW_DELAY_MS
            : 0;
    } catch {
        return 0;
    }
};

export default Engine =>
    class Purchase extends Engine {
        // True once Stop was pressed (the interpreter scope is flagged stopped). Nothing may be bought after that.
        isPurchaseStopped() {
            return Boolean(this.$scope?.stopped);
        }

        purchase(contract_type) {
            if (this.isPurchaseStopped()) return Promise.resolve();
            // A Virtual Hook trade keeps the same pace as a real contract, fast or slow: it waits the same execution-speed
            // delay (Fast: none, Slow: 2 s) and then the time a real purchase takes to reach Deriv (measured on the real
            // trades), so its entry tick is the one a real contract placed at this moment would get.
            const virtual = Boolean(this.vhIsVirtualNext?.());
            const delay = getExecutionDelay() + (virtual ? Math.round(Number(this.vhPaceLatency?.()) || 0) : 0);
            if (!delay) return this.purchaseNow(contract_type);
            return new Promise(resolve => setTimeout(resolve, delay)).then(() => this.purchaseNow(contract_type));
        }

        purchaseNow(contract_type) {
            // Stop was pressed (for example during the Slow-mode wait): do not buy.
            if (this.isPurchaseStopped()) {
                return Promise.resolve();
            }

            // Prevent calling purchase twice
            if (this.store.getState().scope !== BEFORE_PURCHASE) {
                return Promise.resolve();
            }

            // Virtual Hook: trade with zero stake while virtual mode is active.
            if (this.vhIsVirtualNext?.()) {
                return this.virtualPurchase(contract_type);
            }

            // When the last buy request of this purchase left, to measure how long a real purchase takes to place.
            let buy_sent_at = 0;

            const onSuccess = response => {
                const { buy } = response;
                if (buy_sent_at) this.vhNoteRealLatency?.(nowMs() - buy_sent_at);

                // Stop was pressed while this buy was already at Deriv. It cannot be recalled: say so, and do not
                // start following it or carry on from it.
                if (this.isPurchaseStopped()) {
                    notify(
                        'warn',
                        `A trade was already sent to Deriv before Stop and could not be cancelled (transaction ${buy.transaction_id}). Check Reports for its result. No further trades will be placed.`
                    );
                    return;
                }

                contractStatus({
                    id: 'contract.purchase_received',
                    data: buy.transaction_id,
                    buy,
                });

                this.contractId = buy.contract_id;
                this.store.dispatch(purchaseSuccessful());

                // Current Deriv trading workflow requires monitoring the exact
                // purchased contract through proposal_open_contract. The old
                // broad account stream can omit the final settled event for a
                // fast tick contract, which leaves Blockly waiting forever in
                // AFTER_PURCHASE. Attach the contract-specific stream as soon
                // as buy succeeds; OpenContract owns cleanup and recovery.
                this.subscribeOpenContract(this.contractId);

                if (this.is_proposal_subscription_required) {
                    this.renewProposalsOnPurchase();
                }

                delayIndex = 0;
                log(LogTypes.PURCHASE, { transaction_id: buy.transaction_id });
                info({
                    accountID: this.accountInfo.loginid,
                    totalRuns: this.updateAndReturnTotalRuns(),
                    transaction_ids: { buy: buy.transaction_id },
                    contract_type,
                    buy_price: buy.buy_price,
                });
            };

            const onResult = response => (response === STOPPED_BEFORE_BUY ? undefined : onSuccess(response));

            if (this.is_proposal_subscription_required) {
                const { id, askPrice } = this.selectProposal(contract_type);

                // Checked again on every retry, so a buy that is being retried cannot go out after Stop.
                const action = () => {
                    if (this.isPurchaseStopped()) return Promise.resolve(STOPPED_BEFORE_BUY);
                    buy_sent_at = nowMs();
                    return api_base.api.send({ buy: id, price: askPrice });
                };

                this.isSold = false;

                contractStatus({
                    id: 'contract.purchase_sent',
                    data: askPrice,
                });

                if (!this.options.timeMachineEnabled) {
                    return doUntilDone(action).then(onResult);
                }

                return recoverFromError(
                    action,
                    (errorCode, makeDelay) => {
                        // if disconnected no need to resubscription (handled by live-api)
                        if (errorCode !== 'DisconnectError') {
                            this.renewProposalsOnPurchase();
                        } else {
                            this.clearProposals();
                        }

                        const unsubscribe = this.store.subscribe(() => {
                            const { scope, proposalsReady } = this.store.getState();
                            if (scope === BEFORE_PURCHASE && proposalsReady) {
                                makeDelay().then(() => this.observer.emit('REVERT', 'before'));
                                unsubscribe();
                            }
                        });
                    },
                    ['PriceMoved', 'InvalidContractProposal'],
                    delayIndex++
                ).then(onResult);
            }
            const trade_option = tradeOptionToBuy(contract_type, this.tradeOptions);
            const action = () => {
                if (this.isPurchaseStopped()) return Promise.resolve(STOPPED_BEFORE_BUY);
                buy_sent_at = nowMs();
                return api_base.api.send(trade_option);
            };

            this.isSold = false;

            contractStatus({
                id: 'contract.purchase_sent',
                data: this.tradeOptions.amount,
            });

            if (!this.options.timeMachineEnabled) {
                return doUntilDone(action).then(onResult);
            }

            return recoverFromError(
                action,
                (errorCode, makeDelay) => {
                    if (errorCode === 'DisconnectError') {
                        this.clearProposals();
                    }
                    const unsubscribe = this.store.subscribe(() => {
                        const { scope } = this.store.getState();
                        if (scope === BEFORE_PURCHASE) {
                            makeDelay().then(() => this.observer.emit('REVERT', 'before'));
                            unsubscribe();
                        }
                    });
                },
                ['PriceMoved', 'InvalidContractProposal'],
                delayIndex++
            ).then(onResult);
        }
        getPurchaseReference = () => purchase_reference;
        regeneratePurchaseReference = () => {
            purchase_reference = getUUID();
        };
    };
