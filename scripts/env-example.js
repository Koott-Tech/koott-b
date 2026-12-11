#!/usr/bin/env node
/**
 * Writes koott-b/.env.example from config/env.js (story 13.4a; AD-18): every setting,
 * required ones first, each with its one-line purpose and its default; secrets empty.
 *
 *   npm run env:example
 *
 * A test (__tests__/envExample.test.js) fails when the committed file differs from what
 * this writes, so run it after adding or changing a setting.
 */
const fs = require('fs');
const path = require('path');
const env = require('../config/env');

const file = path.join(__dirname, '..', '.env.example');
fs.writeFileSync(file, env.template());
console.log(`Wrote ${path.relative(process.cwd(), file) || '.env.example'} (${env.SETTINGS.filter((s) => s.template !== false).length} settings)`);
