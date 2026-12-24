/**
 * Story 1.2, requirement 6 (R2): the scripts of the stack on this Mac touch only what they made,
 * and its settings bound the memory. What they do on real containers: deploy/local-aws/prove.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('child_process', () => ({ spawnSync: jest.fn() }));
const { spawnSync } = require('child_process');
const { remove, LABEL } = require('../deploy/local-aws/supabaseCopy');
const { adminSql, newSettings, STACK, remove: removeStack } = require('../deploy/local-aws/stack');

const compose = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'local-aws', 'compose.yaml'), 'utf8');

describe('supabaseCopy.js remove', () => {
  const FILTER = ['--filter', `label=${LABEL}=made-up-copy`];
  const go = (found) => {
    spawnSync.mockReset().mockImplementation((_, args) => ({ status: 0, stdout: args[0] === 'ps' ? found.containers : args[1] === 'ls' ? found.networks : '' }));
    remove({ name: 'made-up-copy', envFile: path.join(os.tmpdir(), 'no-such-folder-koott', '.env') });
    return spawnSync.mock.calls.map(([command, args]) => [command, ...args]);
  };

  it('finds what it made by its own label, and removes that by id', () => {
    expect(go({ containers: 'aaa111\nbbb222\n', networks: 'ccc333\n' })).toEqual([
      ['docker', 'ps', '-aq', ...FILTER], ['docker', 'rm', '-f', '-v', 'aaa111', 'bbb222'],
      ['docker', 'network', 'ls', '-q', ...FILTER], ['docker', 'network', 'rm', 'ccc333'],
    ]);
  });
  it('removes nothing when nothing has the label', () => {
    expect(go({ containers: '', networks: '' }).map((c) => c[1] === 'ps' || c[2] === 'ls')).toEqual([true, true]);
  });
});

it('stack.js and supabaseCopy.js run by hand keep their name and ports, and are never started on others', () => {
  expect([STACK.project, STACK.dbPort, STACK.restPort, STACK.newPorts]).toEqual(['koott-local-aws', 55432, 55430, undefined]);
  // One like it, with a settings file nobody has: the real one stays.
  spawnSync.mockReset().mockReturnValue({ status: 0 });
  removeStack({ project: 'made-up', envFile: path.join(os.tmpdir(), 'no-such-folder-koott', '.env'), dbPort: 1, restPort: 2 });
  expect(spawnSync.mock.calls.map(([command, args]) => [command, args[2], ...args.slice(7)])).toEqual([['docker', 'made-up', 'down', '--volumes']]);
});

it('the stand-in for the RDS admin has what AWS gives it: no superuser, no BYPASSRLS', () => {
  expect(adminSql('made-up-password-123')).toMatch(/alter role koott_admin login createdb createrole password 'SCRAM/);
  expect(adminSql('made-up-password-123')).not.toMatch(/superuser|bypassrls/i);
});

it('every port is on this machine only, and the settings differ each time', () => {
  const ports = [...compose.matchAll(/^\s+- "([^"]+:\d+)"$/gm)].map((m) => m[1]);
  expect(ports).toHaveLength(2);
  ports.forEach((p) => expect(p).toMatch(/^127\.0\.0\.1:/));
  expect(newSettings(STACK).PGRST_JWT_SECRET).not.toBe(newSettings(STACK).PGRST_JWT_SECRET);
});

it('PostgREST\'s pool has a size and a lifetime and keeps no statements, so its memory in Postgres has a limit', () => {
  const setting = (name) => Number(new RegExp(`${name}: "(\\d+)"`).exec(compose)[1]);
  expect(setting('PGRST_DB_POOL')).toBeLessThanOrEqual(10);
  expect(setting('PGRST_DB_POOL_MAX_LIFETIME')).toBeLessThan(1800);
  expect(compose).toMatch(/PGRST_DB_PREPARED_STATEMENTS: "false"/); // on, each connection keeps growing
});
