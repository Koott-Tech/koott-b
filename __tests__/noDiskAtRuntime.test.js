/**
 * Story 13.4a, requirement 5 (AD-18): nothing is read from or written to local disk at
 * runtime. No runtime file (everything but scripts/ and __tests__/) writes a file, and none
 * names a key or token file (oauth-tokens.json, tokens.json, google-service-account.json,
 * /etc/secrets/). The token and service-account behaviour is in googleTokensStore.test.js.
 */
const { runtimeFiles, read } = require('./support/envTestKit.cjs');

describe('requirement 5: nothing written to local disk at runtime', () => {
  it('no runtime file writes a file', () => {
    const WRITES = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|mkdir|mkdirSync|copyFile|copyFileSync|rename|renameSync|rmSync|symlink)\s*\(|diskStorage/;
    const found = runtimeFiles().filter((rel) => WRITES.test(read(rel)));
    expect(found).toEqual([]);
  });

  it('no runtime file names a key or token file', () => {
    const found = runtimeFiles().filter((rel) => /oauth-tokens\.json|tokens\.json|google-service-account\.json|\/etc\/secrets/.test(read(rel)));
    expect(found).toEqual([]);
  });
});

