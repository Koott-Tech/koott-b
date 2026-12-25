/**
 * Plays CloudFront with the real templates (story 9.1, criterion 5): what it would keep, and whether two
 * web addresses can get each other's answer. And runs the program that leads the other addresses.
 * It is a model of AWS's description, not CloudFront: README.md says what only the real one can show.
 */
const vm = require('vm');
const { KEPT } = require('../lib/parts');

const KEEP_NOTHING = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';
const all = (templates) => Object.values(templates).flatMap((t) => Object.entries(t.Resources));
const matches = (pattern, path) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(path);
const ruleFor = (config, path) => (config.CacheBehaviors || []).find((b) => matches(b.PathPattern, path)) || config.DefaultCacheBehavior;

/** A CloudFront with an empty store. `ask` gives the answer that this visitor gets. */
function cloudfront(templates, config, app) {
  const policies = new Map(all(templates).filter(([, r]) => r.Type === 'AWS::CloudFront::CachePolicy').map(([id, r]) => [id, r.Properties.CachePolicyConfig]));
  const store = new Map();
  return { store, ask({ path, query = '', ...headers }) {
    const rule = ruleFor(config, path);
    const answer = () => app({ path, query, ...headers });
    if (rule.CachePolicyId === KEEP_NOTHING) return answer();
    const k = policies.get(rule.CachePolicyId.Ref).ParametersInCacheKeyAndForwardedToOrigin;
    const key = JSON.stringify([path, k.QueryStringsConfig.QueryStringBehavior === 'all' ? query : '', ...(k.HeadersConfig.Headers || []).map((h) => headers[h])]);
    if (!store.has(key)) store.set(key, answer());
    return store.get(key);
  } };
}

/** What is wrong, in words. */
function front(templates, settings) {
  const wrong = [];
  const config = (part) => all(templates).map(([, r]) => r).find((r) => r.Type === 'AWS::CloudFront::Distribution' && r.Properties.Tags.some((t) => t.Key === 'koott:part' && t.Value === part))?.Properties.DistributionConfig;
  const app = (asked) => JSON.stringify(asked); // an app whose answer depends on everything it is told
  const hosts = ['www.koott.in', 'mykoott.com'];
  const paths = ['/', '/robots.txt', '/sitemap.xml', '/therapists/a', '/_next/data/x.json', '/api/geo', '/auth/callback', '/api/revalidate', '/api/internal/listing-changed', '/_next/static/a-1.js', '/_next/image'];
  for (const part of ['site', 'api']) {
    for (const path of paths) {
      for (const order of [hosts, [...hosts].reverse()]) {
        const cf = cloudfront(templates, config(part), app);
        for (const Host of [...order, ...order]) if (cf.ask({ path, Host }) !== app({ path, query: '', Host })) wrong.push(`${part}: ${path} on ${Host} gets the answer of the other address`);
        const kept = part === 'site' && KEPT.site.some((p) => matches(p, path));
        if ((cf.store.size > 0) !== kept) wrong.push(`${part}: ${path} is ${kept ? 'not ' : ''}kept`);
      }
    }
  }
  const pictures = cloudfront(templates, config('site'), app);
  for (const query of ['w=1', 'w=2']) for (const Accept of ['image/avif', '*/*']) {
    const asked = { path: '/_next/image', query, Accept, Host: hosts[0] };
    if (pictures.ask(asked) !== app(asked)) wrong.push(`a picture for ${query} and ${Accept} is one for another browser or size`);
  }
  // The jobs and the one-off tasks tell the API and the site from outside, like anybody: "read again" (8.3).
  for (const [part, path] of [['api', '/api/internal/listing-changed'], ['site', '/api/revalidate'], ['api', '/api/payment/webhook']]) {
    const rule = ruleFor(config(part), path);
    if (!rule.AllowedMethods?.includes('POST') || rule.CachePolicyId !== KEEP_NOTHING || !rule.OriginRequestPolicyId) wrong.push(`${part}: a call to ${path} does not arrive as it was sent`);
  }

  const lead = all(templates).map(([, r]) => r).find((r) => r.Type === 'AWS::CloudFront::Function');
  if (Boolean(lead) !== (settings.namesOn && Object.keys(settings.leadNames).length > 0)) wrong.push('the redirect of the other addresses is there when it must not be, or the other way round');
  if (lead) {
    const run = (host, uri, querystring) => JSON.parse(vm.runInNewContext(`${lead.Properties.FunctionCode};JSON.stringify(handler(event))`, { event: { request: { uri, querystring, headers: { host: { value: host } } } } }));
    const many = { a: { value: '1', multiValue: [{ value: '1' }, { value: '2' }] }, 'b%20c': { value: 'x%26y' }, d: { value: '' } };
    for (const [from, to] of Object.entries(settings.leadNames)) {
      for (const [uri, query, wanted] of [['/', {}, '/'], ['/a%20b/', many, '/a%20b/?a=1&a=2&b%20c=x%26y&d']]) {
        const got = run(from, uri, query);
        if (got.statusCode !== 301 || got.headers.location.value !== `https://${to}${wanted}`) wrong.push(`${from}${uri} leads to ${got.headers?.location?.value}`);
      }
      if (settings.leadNames[to]) wrong.push(`${from} needs two redirects`);
    }
    if (run('somebody.example', '/', {}).statusCode !== 404) wrong.push('an unknown address is led somewhere');
  }
  return wrong;
}

module.exports = { front };
