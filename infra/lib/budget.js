/**
 * A budget that warns by email (story 9.1, criterion 10). It stops nothing, and its figures are hours
 * old. One for an environment counts by the label koott:environment, and sees nothing until somebody has
 * switched that label on in the billing console (README.md).
 */
const { CfnBudget } = require('aws-cdk-lib/aws-budgets');
const { BUDGET, TOLD } = require('./parts');
const { given } = require('./base');

function budget(stack, { name, amount, label }) {
  return new CfnBudget(stack, 'Budget', {
    budget: {
      budgetName: name, budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: given(stack, amount), unit: 'USD' },
      // What is used counts, also while AWS credits pay for it. Else it shows $0 until the credits are gone.
      costTypes: { includeCredit: false },
      ...(label && { costFilters: { TagKeyValue: [`user:koott:environment$${label}`] } }),
    },
    notificationsWithSubscribers: BUDGET.map(([notificationType, threshold]) => ({
      notification: { notificationType, threshold, thresholdType: 'PERCENTAGE', comparisonOperator: 'GREATER_THAN' },
      subscribers: TOLD.map((who) => ({ subscriptionType: 'EMAIL', address: given(stack, who) })),
    })),
  });
}
module.exports = { budget };
