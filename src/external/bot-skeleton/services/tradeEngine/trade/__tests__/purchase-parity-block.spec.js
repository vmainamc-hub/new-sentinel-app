jest.mock('@deriv-com/translations', () => ({ localize: text => text }));
jest.mock('../../../../scratch/utils', () => ({ excludeOptionFromContextMenu: jest.fn(), modifyContextMenu: jest.fn() }));

const colour = { colour: '#111', colourSecondary: '#222', colourTertiary: '#333' };

beforeAll(() => {
    global.window.Blockly = {
        Blocks: {},
        Colours: { Special1: colour },
        Categories: { Before_Purchase: 'before_purchase' },
        JavaScript: { javascriptGenerator: { forBlock: {} } },
    };
    require('../../../../scratch/blocks/Binary/Before Purchase/purchase_parity');
});

const gen = () => window.Blockly.JavaScript.javascriptGenerator.forBlock.purchase_parity;

describe('purchase_parity block', () => {
    it('offers Even and Odd whatever the trade definition is', () => {
        const def = Object.create(window.Blockly.Blocks.purchase_parity).definition();
        expect(def.args0[0].options.map(o => o[1])).toEqual(['DIGITEVEN', 'DIGITODD']);
    });

    it('generates the purchase call', () => {
        expect(gen()({ getFieldValue: () => 'DIGITEVEN' })).toBe("Bot.purchase('DIGITEVEN');\n");
        expect(gen()({ getFieldValue: () => 'DIGITODD' })).toBe("Bot.purchase('DIGITODD');\n");
    });
});
