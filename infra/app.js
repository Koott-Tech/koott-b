/**
 * The set-up of one environment (story 9.1). `npx cdk <command> -c environment=staging` runs this. README.md
 * says who runs what. It asks AWS nothing: the account comes from the person's own sign-in at deploy time.
 */
const { Validations } = require('aws-cdk-lib');
const { AwsSolutionsChecks } = require('cdk-nag');
const { settingsOf } = require('./settings');
const { build } = require('./lib/build');
const { acknowledge } = require('./checks/accepted');

const app = build((from) => settingsOf(from.node.tryGetContext('environment')));
// Amazon's list of good practice looks at every build, so a deploy cannot go past a new warning either.
Validations.of(app).addPlugins(new AwsSolutionsChecks());
acknowledge(app);
app.synth();
