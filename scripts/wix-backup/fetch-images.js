#!/usr/bin/env node
/**
 * Re-download the backup's images from its manifest (story 15.2). The images folder is not in
 * git (75 MB, over the 60 MB limit), so a fresh clone has only images.json: one entry per file
 * with the koott.in (Wix) URL it came from and its sha256. This fetches every file that is
 * missing (GET only, 4 at a time) and checks each against its sha256.
 *
 *   node scripts/wix-backup/fetch-images.js [--dir data/wix-backup-2026-12-10]
 *
 * Exit 1 if a file cannot be fetched or its sha256 differs (Wix changed or removed it).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { get, pool } = require('./fetch');
const { isLibrary } = require('./library');

async function main() {
  const i = process.argv.indexOf('--dir');
  const dir = path.resolve(i > -1 ? process.argv[i + 1] : path.join(__dirname, '..', '..', 'data', 'wix-backup-2026-12-10'));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'images.json'), 'utf8')).items.filter((m) => !isLibrary(m.wix_media_id)); // library.js: never fetched
  fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
  let fetched = 0; let present = 0; const bad = [];
  await pool(manifest, async (m) => {
    const dest = path.join(dir, 'images', m.file);
    let buf = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
    if (buf) present += 1;
    else {
      try {
        const res = await get(m.source_url, { as: 'buffer', accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        buf = res.body;
        fs.writeFileSync(dest, buf);
        fetched += 1;
      } catch (e) { bad.push(`${m.file}: ${e.message}`); return; }
    }
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (sha !== m.sha256) bad.push(`${m.file}: sha256 differs from the manifest`);
  }, { pauseMs: 100 });
  console.log(`${manifest.length} image(s): ${present} present, ${fetched} fetched, ${bad.length} problem(s)`);
  bad.forEach((b) => console.error(`  ${b}`));
  if (bad.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e.message); process.exit(1); });
