#!/usr/bin/env node
/**
 * Refresh data/site-footer-default.json from koott-f's DEFAULT_FOOTER.
 *
 * Loads koott-f/src/data/footerConfig.js through its real module graph (jiti, with
 * koott-f's "@" alias) so its imports (sitePages.js, lib/contact, ...) resolve.
 * Reads koott-f only; writes only the JSON in this repo.
 *
 *   node scripts/footer/exportFooterDefault.js [path/to/koott-f]   (default ../koott-f)
 */
const fs = require('fs');
const path = require('path');
const { validateFooter, DEFAULT_JSON } = require('./footerData');

const kf = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', '..', 'koott-f'));
const jiti = require(path.join(kf, 'node_modules', 'jiti'))(__filename, {
  alias: { '@': path.join(kf, 'src') }, interopDefault: true,
});
const { DEFAULT_FOOTER } = jiti(path.join(kf, 'src', 'data', 'footerConfig.js'));
const footer = validateFooter(JSON.parse(JSON.stringify(DEFAULT_FOOTER)));
fs.writeFileSync(DEFAULT_JSON, JSON.stringify(footer, null, 2) + '\n');
console.log(`wrote ${path.relative(process.cwd(), DEFAULT_JSON)}: ${footer.columns.length} columns`);
