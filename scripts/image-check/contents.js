/**
 * What may be in a koott-b image, for check.js and __tests__/imageRules.test.js.
 *
 *   ownLayers(history)         which layers this Dockerfile added on top of the Node image
 *   badFiles(names)            files of such a layer that should not be there
 *   missingFiles(names)        scripts that belong into the image (commands.js) and are in no layer
 *   notYet(names)              files that go in once they are made (commands.js) and are in no layer
 *   secretsIn(file, text)      kinds of secret in one file: never the value
 */
const { SETTINGS } = require('../../config/env');
const { IN_IMAGE, NOT_YET } = require('./commands');

const APP_FILE = /^(package(-lock)?\.json|(server|worker)\.js|(analytics|config|controllers|jobs|middleware|routes|services|utils)\/([\w.-]+\/)*[\w.-]+\.js|assets\/(Certificate\.png|GreatVibes-Regular\.ttf|koott-letterhead(-bigfive|-kalyana)?\.pdf|kalyana-couple-comparison-template\.pdf)|certs\/(rds-global-bundle\.pem|supabase-root-2021\.crt)|templates\/[\w-]+\.pdf|supabase\/migrations\/\d{4}_\w+\.sql)$/;
const NEVER = /(^|\/)(\.env[^/]*|\.git|\.npmrc|\.aws|\.ssh|oauth-tokens\.json|tokens\.json|google-service-account\.json|id_(rsa|ed25519))(\/|$)|\.(p12|pfx|key)$/i;
const TESTS = /(^|\/)(__tests__|coverage)(\/|$)|\.(test|spec)\.js$/;
/** npm's own empty file, in the Node image. */
const BASE_FILE = 'usr/local/lib/node_modules/npm/.npmrc';
/** The last step of the Node image; every step after it is this Dockerfile's. */
const BASE_END = /^CMD \["node"\]/;

/** For each layer, whether this Dockerfile made it; null when the history does not say. */
function ownLayers(history) {
  const end = history.findIndex((h) => BASE_END.test(h.created_by || ''));
  if (end < 0) return null;
  return history.map((h, i) => ({ layer: !h.empty_layer, own: i > end })).filter((h) => h.layer).map((h) => h.own);
}

const inPackages = (f) => f.startsWith('app/node_modules/');

/** Names as tar lists them, with no leading slash. A layer of ours holds /app and nothing else. */
function badFiles(names, own) {
  return names.flatMap((f) => {
    const deleted = f.match(/^(.*\/)?\.wh\.(.+)$/);
    // Deleting hides a file: it is still in the layer before, for anyone who has the image.
    if (deleted) return own ? [`${deleted[1] || ''}${deleted[2]} (deleted, still in an earlier layer)`] : [];
    if (NEVER.test(f) && f !== BASE_FILE) return [f];
    if (!own || inPackages(f)) return [];
    return f.startsWith('app/') && (APP_FILE.test(f.slice(4)) || IN_IMAGE.includes(f.slice(4)) || f.slice(4) in NOT_YET) && !TESTS.test(f) ? [] : [f];
  });
}

const missingFiles = (names) => IN_IMAGE.filter((f) => !names.includes(`app/${f}`));
const notYet = (names, made = NOT_YET) => Object.keys(made).filter((f) => !names.includes(`app/${f}`)).map((f) => `${f}: ${made[f]}`);

const PATTERNS = {
  'private key': /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\s*[A-Za-z0-9+/]{40}/,
  'AWS key': /\b(?!AKIAIOSFODNN7EXAMPLE\b)(?:AKIA|ASIA)[0-9A-Z]{16}\b/, // the one Amazon's own documentation prints
  'Razorpay key': /\brzp_(?:live|test)_[A-Za-z0-9]{10,}/,
  'signed token': /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/,
  'Google key': /\bAIza[0-9A-Za-z_-]{35}\b|\bGOCSPX-[A-Za-z0-9_-]{20,}/,
  'other token': /\b(?:ghp_|github_pat_|xox[bap]-|sk_live_|sb_secret_|sbp_)[A-Za-z0-9_-]{16,}/,
  'database password': /\bpostgres(?:ql)?:\/\/[^\s:/'"`$<{]+:(?!postgres@)[^\s@'"`$<{]+@(?!host\b)/,
};

// The three rules below are for koott-b's own code only: packages are full of examples.
const GIVEN = String.raw`['"]?\]?\s*(?:=|:|\|\||\?\?)\s*(['"\`])`;
/** A secret setting by its own name, given any value in the code. */
const SETTING = new RegExp(String.raw`\b(?:${SETTINGS.filter((s) => s.secret).map((s) => s.name).join('|')})${GIVEN}((?!\1)[^\n]){6,}?\1`);
/** Anything called a secret, password, token or key, unless the value is plain words_like_this. */
const NAMED = new RegExp(String.raw`(?:secret|passw(?:or)?d|token|credential|(?:api|access|private|signing)_?key)\w*${GIVEN}(?![a-z]+(?:_[a-z]+)*\1)(?:(?!\1)[^\s$]){12,}\1`, 'i');
const RANDOM = /(['"`])([A-Za-z0-9+/_=-]{32,})\1/g;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Bits per character: words and ids stay below about 3.3, a random key does not. */
function entropy(s) {
  const counts = new Map();
  for (const c of s) counts.set(c, (counts.get(c) || 0) + 1);
  return [...counts.values()].reduce((sum, n) => sum - (n / s.length) * Math.log2(n / s.length), 0);
}
/** Fingerprints that are public, each by its whole value: any other one still counts as a key. */
const FINGERPRINTS = ['a5e9af9eb90472199c2b5ab391c98f72', '4bbf5ca91095aa4649c9dae29aadd738']; // of functions in migrations 0067 and 0077, in production-upgrade/answers.js
const looksRandom = (s) => !FINGERPRINTS.includes(s) && /\d/.test(s) && /[a-z]/i.test(s) && !/abcdefgh/i.test(s) && !UUID.test(s) && entropy(s) > 3.3;

const patternsIn = (text) => Object.keys(PATTERNS).filter((kind) => PATTERNS[kind].test(text));

function secretsIn(file, text) {
  // Examples in the READMEs of pg.
  const kinds = patternsIn(text).filter((kind) => !(kind === 'database password' && /node_modules\/.*\.md$/.test(file)));
  if (inPackages(file) || !/\.(js|json|sql)$/.test(file) || /package-lock\.json$/.test(file)) return kinds;
  if (SETTING.test(text) || NAMED.test(text)) kinds.push('a secret written in the code');
  // The old site's content is full of fingerprints and ids; the rules above still hold for it.
  if (!/^app\/data\/wix-/.test(file) && [...text.matchAll(RANDOM)].some((m) => looksRandom(m[2]))) kinds.push('a random key written in the code');
  return kinds;
}

module.exports = { ownLayers, badFiles, missingFiles, notYet, secretsIn, patternsIn };
