/**
 * What an AWS account has only once, for staging and production together (story 9.1): the image stores,
 * whose names are the same for both (deploy/release/names.js), GitHub as a sign-in, and the budget of the
 * whole account. It holds nothing of either environment, so both builds give the same template.
 */
const { CfnRepository } = require('aws-cdk-lib/aws-ecr');
const { CfnOIDCProvider } = require('aws-cdk-lib/aws-iam');
const { keep } = require('./base');
const { budget } = require('./budget');

module.exports = function account(stack, { names }) {
  for (const [id, name] of [['ApiImages', names.images.api], ['SiteImages', names.images.site]]) {
    // A name once given stays with its image: what was tried on staging is what production gets.
    // Nothing is thrown away by itself. A release may have to go back to an old one.
    keep(new CfnRepository(stack, id, { repositoryName: name, imageTagMutability: 'IMMUTABLE', imageScanningConfiguration: { scanOnPush: true }, encryptionConfiguration: { encryptionType: 'AES256' } }));
  }
  keep(new CfnOIDCProvider(stack, 'GitHub', { url: 'https://token.actions.githubusercontent.com', clientIdList: ['sts.amazonaws.com'] }));
  budget(stack, { name: 'koott-account', amount: 'AccountDollars' });
};
