import { localize } from '@deriv-com/translations';

/* Buys Only Ups and Only Downs together (see services/tradeEngine/trade/PairPurchase.js). */
window.Blockly.Blocks.purchase_pair = {
    init() {
        this.jsonInit({
            message0: localize('Purchase Only Ups and Only Downs together'),
            previousStatement: null,
            colour: window.Blockly.Colours.Special1.colour,
            colourSecondary: window.Blockly.Colours.Special1.colourSecondary,
            colourTertiary: window.Blockly.Colours.Special1.colourTertiary,
            tooltip: localize('Buys both sides with the same stake and duration.'),
            category: window.Blockly.Categories.Before_Purchase,
        });
    },
    restricted_parents: ['before_purchase'],
};
window.Blockly.JavaScript.javascriptGenerator.forBlock.purchase_pair = () => 'Bot.purchasePair();\n';

window.Blockly.Blocks.pair_wins = {
    init() {
        this.jsonInit({
            message0: localize('Winning sides of the pair'),
            output: 'Number',
            colour: window.Blockly.Colours.Special1.colour,
            colourSecondary: window.Blockly.Colours.Special1.colourSecondary,
            colourTertiary: window.Blockly.Colours.Special1.colourTertiary,
            tooltip: localize('1 if one side won, 0 if both lost, -1 if both sides were not bought.'),
            category: window.Blockly.Categories.After_Purchase,
        });
    },
};
window.Blockly.JavaScript.javascriptGenerator.forBlock.pair_wins = () => [
    'Bot.getPairWins()',
    window.Blockly.JavaScript.javascriptGenerator.ORDER_FUNCTION_CALL,
];
