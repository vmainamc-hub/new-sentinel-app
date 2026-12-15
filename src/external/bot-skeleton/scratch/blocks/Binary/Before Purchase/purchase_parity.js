import { localize } from '@deriv-com/translations';
import { excludeOptionFromContextMenu, modifyContextMenu } from '../../../utils';

/*
 * Purchase Even / Odd. A normal Purchase block only offers the contract types of the Trade definition (for example
 * Over / Under), so a bot that trades Under and switches to Even or Odd after a loss could not buy the second type.
 * This block buys DIGITEVEN or DIGITODD whatever the Trade definition is. The Trade definition's barrier is not sent
 * for these two contracts (see tradeOptionToBuy). Needs Stake basis and no Payout / Ask price blocks, like Purchase.
 */
window.Blockly.Blocks.purchase_parity = {
    init() {
        this.jsonInit(this.definition());
        // Ensure one of this type per statement-stack
        this.setNextStatement(false);
    },
    definition() {
        return {
            message0: localize('Purchase {{ contract_type }}', { contract_type: '%1' }),
            args0: [
                {
                    type: 'field_dropdown',
                    name: 'PURCHASE_LIST',
                    options: [
                        [localize('Even'), 'DIGITEVEN'],
                        [localize('Odd'), 'DIGITODD'],
                    ],
                },
            ],
            previousStatement: null,
            colour: window.Blockly.Colours.Special1.colour,
            colourSecondary: window.Blockly.Colours.Special1.colourSecondary,
            colourTertiary: window.Blockly.Colours.Special1.colourTertiary,
            tooltip: localize('Purchases an Even or Odd contract, whatever the Trade definition trades.'),
            category: window.Blockly.Categories.Before_Purchase,
        };
    },
    meta() {
        return {
            display_name: localize('Purchase Even/Odd'),
            description: localize(
                'Buys an Even or Odd last-digit contract even when the Trade definition is Over/Under. Use it inside Purchase conditions.'
            ),
            key_words: localize('buy even odd'),
        };
    },
    customContextMenu(menu) {
        const menu_items = [localize('Enable Block'), localize('Disable Block')];
        excludeOptionFromContextMenu(menu, menu_items);
        modifyContextMenu(menu);
    },
    restricted_parents: ['before_purchase'],
};

window.Blockly.JavaScript.javascriptGenerator.forBlock.purchase_parity = block => {
    const purchaseList = block.getFieldValue('PURCHASE_LIST') === 'DIGITODD' ? 'DIGITODD' : 'DIGITEVEN';
    return `Bot.purchase('${purchaseList}');\n`;
};
