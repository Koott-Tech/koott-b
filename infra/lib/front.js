/**
 * CloudFront: one for the site, one for the API, one for public media, and one that leads the other
 * addresses to the right one (story 9.1, criterion 5).
 *
 * It does not tell two web addresses apart in what it keeps, unless `Host` is part of the key. So it
 * keeps built files and resized pictures only, with the address in their key, and everything else is
 * asked for each time. Its log is in frontLog.js.
 */
const { Aws, CfnOutput, Stack } = require('aws-cdk-lib');
const cf = require('aws-cdk-lib/aws-cloudfront');
const { CfnBucketPolicy } = require('aws-cdk-lib/aws-s3');
const { ERRORS, PORTS } = require('./parts');
const { doc, given, join, keep, part } = require('./base');
const { leadCode } = require('./lead');
const { passwordCode } = require('./password');

const cap = (w) => w[0].toUpperCase() + w.slice(1);
/** Amazon's ready-made rules, the same number in every account. */
const READY = {
  keepNothing: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // CachingDisabled
  keepFiles: '658327ea-f89d-4fab-a63d-7e88639e58f6', // CachingOptimized
  passAll: '216adef6-5c7f-47e4-b989-5492eafa07d3', // AllViewer: with Host, cookies and the query
  mediaHeaders: '67f7725c-6f97-4210-82d7-5512b31e9d03', // SecurityHeadersPolicy
};
const EVERY_METHOD = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'];
const YEAR = 365 * 24 * 3600;

module.exports = function front(stack, { s, names, services, data }) {
  const kind = s.namesOn ? 'encrypted' : 'plain';
  const certificate = s.namesOn
    ? { acmCertificateArn: given(stack, 'FrontCertificate'), sslSupportMethod: 'sni-only', minimumProtocolVersion: 'TLSv1.2_2021' }
    : { cloudFrontDefaultCertificate: true };
  const front1 = (id, tag, comment, aliases, config) => new cf.CfnDistribution(stack, id, { tags: part(tag), distributionConfig: {
    enabled: true, comment: `Koott ${s.environment}: ${comment}`, httpVersion: 'http2and3', ipv6Enabled: true, priceClass: 'PriceClass_200', // India is in it
    ...(s.namesOn && { aliases }), viewerCertificate: certificate,
    // Else it keeps an error for 10 seconds, and shows one person's to the next.
    customErrorResponses: ERRORS.map((errorCode) => ({ errorCode, errorCachingMinTtl: 0 })), ...config,
  } });

  /**
   * The way to one door of the load balancer, inside AWS: nothing of it is on the internet. AWS changes
   * none while a CloudFront uses it, so the encrypted one is another part than the plain one.
   */
  const inside = (app) => {
    const way = new cf.CfnVpcOrigin(stack, `${cap(app)}Way${s.namesOn ? 'Encrypted' : ''}`, { vpcOriginEndpointConfig: {
      name: `${names.prefix}-${app}${s.namesOn ? '-encrypted' : ''}`, arn: services.balancer.ref, httpPort: PORTS.front.plain[app], httpsPort: PORTS.front.encrypted[app],
      originProtocolPolicy: kind === 'encrypted' ? 'https-only' : 'http-only', originSslProtocols: ['TLSv1.2'],
    } });
    // 120 s is the most without asking AWS: a large file waits up to 60 s for its turn in koott-b (5.9).
    // One try: a second one after a time-out would send a payment or a booking twice.
    return { id: 'inside', domainName: services.balancer.attrDnsName, connectionAttempts: 1, vpcOriginConfig: { vpcOriginId: way.attrId, originReadTimeout: 120, originKeepaliveTimeout: 60 } };
  };
  const limit = s.floodLimit ? { webAclId: given(stack, 'FrontLimit') } : {};
  const behaviour = (more) => ({ targetOriginId: 'inside', viewerProtocolPolicy: 'redirect-to-https', compress: true, cachePolicyId: READY.keepNothing, allowedMethods: ['GET', 'HEAD'], ...more });

  // ── The site ───────────────────────────────────────────────────────────────
  const kept = (id, what, ttl, key) => new cf.CfnCachePolicy(stack, id, { cachePolicyConfig: { name: `${names.prefix}-${what}`, ...ttl, parametersInCacheKeyAndForwardedToOrigin: {
    cookiesConfig: { cookieBehavior: 'none' }, enableAcceptEncodingGzip: false, enableAcceptEncodingBrotli: false, ...key,
  } } });
  // Their names change with what is in them. The address is in the key, and so reaches the site, which
  // needs it: without it the encrypted way to the load balancer would not know the certificate either.
  const built = kept('BuiltFiles', 'built-files', { minTtl: 0, defaultTtl: 0, maxTtl: YEAR }, { headersConfig: { headerBehavior: 'whitelist', headers: ['Host'] }, queryStringsConfig: { queryStringBehavior: 'none' }, enableAcceptEncodingGzip: true, enableAcceptEncodingBrotli: true });
  // Size and quality stand in the query, and the form depends on what the browser takes.
  const pictures = kept('Pictures', 'pictures', { minTtl: 0, defaultTtl: 0, maxTtl: YEAR }, { headersConfig: { headerBehavior: 'whitelist', headers: ['Accept', 'Host'] }, queryStringsConfig: { queryStringBehavior: 'all' } });
  const withPlace = new cf.CfnOriginRequestPolicy(stack, 'WithPlace', { originRequestPolicyConfig: {
    name: `${names.prefix}-with-place`, comment: 'Everything the visitor sent, with the country that CloudFront found',
    headersConfig: { headerBehavior: 'allViewerAndWhitelistCloudFront', headers: ['CloudFront-Viewer-Country'] },
    cookiesConfig: { cookieBehavior: 'all' }, queryStringsConfig: { queryStringBehavior: 'all' },
  } });
  const password = s.sitePassword && new cf.CfnFunction(stack, 'SitePassword', { name: `${names.prefix}-password`, autoPublish: true, functionCode: passwordCode(given(stack, 'SitePasswordHash')), functionConfig: { comment: 'One shared password in front of the site', runtime: 'cloudfront-js-2.0' } });
  const site = front1('SiteFront', 'site', 'the site', s.siteNames, {
    origins: [inside('site')], ...limit,
    defaultCacheBehavior: behaviour({ originRequestPolicyId: withPlace.ref, allowedMethods: EVERY_METHOD, ...(password && { functionAssociations: [{ eventType: 'viewer-request', functionArn: password.attrFunctionArn }] }) }),
    cacheBehaviors: [
      behaviour({ pathPattern: '/_next/static/*', cachePolicyId: built.ref }),
      behaviour({ pathPattern: '/_next/image*', cachePolicyId: pictures.ref, compress: false }),
    ],
  });

  // ── The API ────────────────────────────────────────────────────────────────
  // Never a redirect: a form sent without encryption is refused, not sent once more.
  const api = front1('ApiFront', 'api', 'the API', s.apiNames, {
    origins: [inside('api')], ...limit,
    defaultCacheBehavior: behaviour({ viewerProtocolPolicy: 'https-only', originRequestPolicyId: READY.passAll, allowedMethods: EVERY_METHOD }),
  });

  // ── Public media ───────────────────────────────────────────────────────────
  const signs = new cf.CfnOriginAccessControl(stack, 'MediaSign', { originAccessControlConfig: { name: `${names.prefix}-media`, originAccessControlOriginType: 's3', signingBehavior: 'always', signingProtocol: 'sigv4' } });
  const media = front1('MediaFront', 'media', 'public pictures and voice intros', [s.mediaName].filter(Boolean), {
    origins: [{ id: 'media', domainName: data.buckets.public.attrRegionalDomainName, originAccessControlId: signs.attrId, s3OriginConfig: { originAccessIdentity: '' } }],
    defaultCacheBehavior: behaviour({ targetOriginId: 'media', cachePolicyId: READY.keepFiles, responseHeadersPolicyId: READY.mediaHeaders }),
  });
  keep(new CfnBucketPolicy(stack, 'PublicMediaPolicy', { bucket: data.buckets.public.ref, policyDocument: doc(
    data.onlyEncrypted(data.buckets.public),
    { Effect: 'Allow', Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:GetObject', Resource: join(data.buckets.public.attrArn, '/*'), Condition: { StringEquals: { 'AWS:SourceArn': join('arn:', Stack.of(stack).partition, ':cloudfront::', Aws.ACCOUNT_ID, ':distribution/', media.ref) } } },
  ) }));

  // ── The other addresses ────────────────────────────────────────────────────
  const leads = Object.keys(s.leadNames);
  if (s.namesOn && leads.length) {
    const code = new cf.CfnFunction(stack, 'Lead', { name: `${names.prefix}-lead`, autoPublish: true, functionCode: leadCode(s.leadNames), functionConfig: { comment: 'One permanent redirect to the right address', runtime: 'cloudfront-js-2.0' } });
    front1('LeadFront', 'lead', 'addresses that lead to another', leads, {
      // It answers everything itself. CloudFront wants the name of somebody behind it all the same.
      origins: [{ id: 'nobody', domainName: 'nobody.invalid', customOriginConfig: { originProtocolPolicy: 'https-only', originSslProtocols: ['TLSv1.2'] } }],
      // Without encryption too: else it would be two redirects, one to https and one to the address.
      defaultCacheBehavior: behaviour({ targetOriginId: 'nobody', viewerProtocolPolicy: 'allow-all', functionAssociations: [{ eventType: 'viewer-request', functionArn: code.attrFunctionArn }] }),
    });
  }

  for (const [id, made, what] of [['Site', site, 'site-front'], ['Api', api, 'api-front'], ['Media', media, 'MEDIA_URL, while mediaName is not on']]) {
    new CfnOutput(stack, `${id}Address`, { value: made.attrDomainName, description: `For ${what}` });
    new CfnOutput(stack, `${id}Id`, { value: made.ref });
  }
};
