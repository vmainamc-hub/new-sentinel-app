jest.mock('@/components/shared', () => ({
    findValueByKeyRecursively: jest.fn(),
    formatTime: jest.fn(),
    getRoundedNumber: jest.fn(),
    isEmptyObject: value => !value || Object.keys(value).length === 0,
}));
jest.mock('@/constants/backend-error-messages', () => ({ getLocalizedErrorMessage: jest.fn() }));
jest.mock('@/external/bot-skeleton/constants', () => ({ config: jest.fn() }));
jest.mock('@deriv-com/translations', () => ({ localize: text => text }));
jest.mock('../../../../utils/observer', () => ({ observer: {} }));
jest.mock('../broadcast', () => ({ error: jest.fn() }));

import { tradeOptionToBuy } from '../helpers';

const options = {
    amount: 1,
    basis: 'stake',
    currency: 'USD',
    duration: 1,
    duration_unit: 't',
    symbol: 'R_100',
    prediction: 5,
};

describe('tradeOptionToBuy barrier', () => {
    it('sends the barrier for Under', () => {
        expect(tradeOptionToBuy('DIGITUNDER', options).parameters.barrier).toBe(5);
    });

    it.each(['DIGITEVEN', 'DIGITODD'])('does not send the Over/Under barrier for %s', type => {
        const { parameters } = tradeOptionToBuy(type, options);
        expect(parameters.contract_type).toBe(type);
        expect(parameters).not.toHaveProperty('barrier');
    });
});
