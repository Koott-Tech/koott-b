/**
 * All stacks of one environment (story 9.1). The names given to the parts in these files are their
 * identity: a renamed part is replaced by a new one, and what the old one held is gone or left behind.
 * So they are never "tidied".
 */
const { App, Stack, Tags } = require('aws-cdk-lib');
const { budget } = require('./budget');
const { namesOf } = require('./parts');

const HERE = 'ap-south-1';
/** CloudFront is run from here. Only what AWS takes nowhere else lives in it. */
const FAR = 'us-east-1';

/**
 * settings: the checked settings, or a function that reads them with the app's own context.
 * Only the region is fixed. No account: so the build cannot look anything up, and the same templates
 * come out whoever builds them.
 */
function build(settings, props = {}) {
  const app = new App({ analyticsReporting: false, ...props, context: {
    // What one stack uses of another cannot be taken away under it. So a setting must never add or remove
    // such a use, or switching it off would be refused half way; the check compares them.
    '@aws-cdk/core:defaultCrossStackReferences': 'strong', ...props.context,
  } });
  const s = typeof settings === 'function' ? settings(app) : settings;
  const names = namesOf(s.environment);
  const stack = (name, what, region = HERE, prefix = names.prefix) => {
    const made = new Stack(app, `${prefix}-${name}`, { env: { region }, description: `Koott, ${prefix === names.prefix ? s.environment : 'both environments'}: ${what}`, terminationProtection: true });
    Tags.of(made).add('koott:environment', prefix === names.prefix ? s.environment : 'shared');
    return made;
  };
  const x = { s, names };
  // One for the whole account, the same whichever environment is built: the image stores have one name
  // for both, and AWS takes GitHub as a sign-in only once.
  require('./account')(stack('account', 'image stores, GitHub as a sign-in, the budget of the account', HERE, 'koott'), x);
  // A stack of its own, so that it can be there before the first part that costs money.
  budget(stack('budget', 'the budget'), { name: names.prefix, amount: 'BudgetDollars', label: s.environment });
  x.network = require('./network')(stack('network', 'the network and who may speak to whom'), x);
  x.data = require('./data')(stack('data', 'the database, the files and the key of the secrets'), x);
  x.services = require('./services')(stack('services', 'what runs, and the load balancer'), x);
  if (s.floodLimit) require('./limit')(stack('limit', 'the flood limit in front of the site and the API', FAR), x);
  x.front = require('./front')(stack('front', 'CloudFront for the site, the API and public media'), x);
  require('./frontLog')(stack('front-log', 'the log of CloudFront', FAR), x);
  require('./watch')(stack('watch', 'the alarms'), x);
  require('./access')(stack('access', 'the two roles of a release'), x);
  return app;
}

module.exports = { build };
