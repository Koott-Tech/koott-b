/**
 * Story 13.4a, requirement 4 (AD-18; CH-11): no default names a real host. With only the
 * required settings set, no setting's value holds vercel.app, koott.in or any other public
 * host (URLs and email domains alike); the one exempt default is a match key koott-b compares
 * logins with and never contacts. Runtime code has no own-site URL fallback either.
 */
const { runtimeFiles, read, REQUIRED_OK } = require('./support/envTestKit.cjs');

const loadEnv = () => require('../config/env');

describe('requirement 4: no default names a real host', () => {
  const ALLOWED_HOSTS = /^(localhost|127\.0\.0\.1|::1|\[::1\]|host\.docker\.internal|.*\.(test|invalid|example|localhost))$/;

  it('with only the required settings set, no default holds a public host', () => {
    const env = loadEnv();
    require('./support/envTestKit.cjs').withEnv(REQUIRED_OK, () => {
      const found = [];
      env.SETTINGS.filter((s) => !s.required && !s.matchKey).forEach((s) => {
        const value = env[s.name];
        const text = Array.isArray(value) ? value.join(',') : String(value ?? '');
        if (/vercel\.app|koott\.(in|com)|mykoott|kutikkal/i.test(text)) found.push(`${s.name}: ${text}`);
        for (const m of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/\[?([^/:\]\s]+)/gi)) if (!ALLOWED_HOSTS.test(m[1])) found.push(`${s.name}: ${m[1]}`);
        for (const m of text.matchAll(/@([a-z0-9.-]+\.[a-z]{2,})/gi)) if (!ALLOWED_HOSTS.test(m[1])) found.push(`${s.name}: ${m[1]}`);
        if (/\.apps\.googleusercontent\.com/.test(text)) found.push(`${s.name}: a Google client id`);
      });
      expect(found).toEqual([]);
    });
  });

  it('the one exempt default is a match key, never a host koott-b contacts', () => {
    const exempt = loadEnv().SETTINGS.filter((s) => s.matchKey).map((s) => s.name);
    expect(exempt).toEqual(['FREE_ASSESSMENT_PSYCHOLOGIST_EMAIL']);
  });

  it('no runtime file falls back to an own-site URL (vercel.app, koott.in, koott.com)', () => {
    const found = [];
    runtimeFiles().forEach((rel) => {
      read(rel).split('\n').forEach((line, i) => {
        const code = line.replace(/^\s*(\*|\/\/).*$/, '');
        if (/['"`]https?:\/\/[a-z0-9.-]*(vercel\.app|koott\.in|koott\.com)/i.test(code)) found.push(`${rel}:${i + 1}`);
      });
    });
    expect(found).toEqual([]);
  });
});

