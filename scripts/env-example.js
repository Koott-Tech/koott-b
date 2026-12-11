#!/usr/bin/env node
/**
 * Writes koott-b/.env.example from config/env.js (story 13.4a; AD-18): every setting,
 * required ones first, each with its one-line purpose and its default; secrets empty.
 *
 *   npm run env:example
 *
 * The file is git-ignored and not published (3215837): share it outside the repo. A test
 * (__tests__/envExample.test.js) fails when a local copy differs from what this writes.
 */
const fs = require('fs');
const path = require('path');
const env = require('../config/env');

const file = path.join(__dirname, '..', '.env.example');
fs.writeFileSync(file, env.template());
console.log(`Wrote ${path.relative(process.cwd(), file) || '.env.example'} (${env.SETTINGS.filter((s) => s.template !== false).length} settings)`);
