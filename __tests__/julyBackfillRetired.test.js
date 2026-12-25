/** Story 5.8: the old backfill of shares had rules of its own. It must not write again, and reads nothing. */
const { spawnSync } = require('child_process');
const { readFileSync } = require('fs');
const file = require('path').join(__dirname, '../scripts/backfill-session-commissions-from-july.js');

test('it refuses, names the script to use, and has nothing left that could write', () => {
  const { status, stderr, stdout } = spawnSync(process.execPath, [file], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  expect([status, stdout]).toEqual([1, '']);
  expect(stderr).toMatch(/^Refusing: .*backfill-package-commissions\.js/);
  expect(readFileSync(file, 'utf8')).not.toMatch(/require\(|supabase/);
});
