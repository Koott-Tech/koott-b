/**
 * scripts/live-therapists/production/build-sql.js: the committed production SQL is what the
 * builder makes from the bundle today, values are quoted safely, and section A is read-only.
 * (The SQL itself was run against a scratch copy of the local database; see the README.)
 */
const fs = require('fs');
const path = require('path');
const { build, lit, typed } = require('../scripts/live-therapists/production/build-sql');

const DIR = path.join(__dirname, '..', 'scripts', 'live-therapists', 'production');
const committed = fs.readFileSync(path.join(DIR, '0041-slug-load.sql'), 'utf8');
const bundle = require('../data/live-therapists-2026-12-09.json');

describe('0041-slug-load.sql', () => {
  it('is up to date with the bundle (run build-sql.js after changing it)', () => {
    expect(build(bundle, 'data/live-therapists-2026-12-09.json')).toBe(committed);
  });

  it('section A only reads; section B is one transaction that commits once', () => {
    const [a, b] = committed.split('-- SECTION B (writes');
    // Statements only: comments and quoted values (SEO text says "update" etc.) removed.
    const sectionA = a.slice(a.indexOf('-- SECTION A (read-only'))
      .replace(/'(?:[^']|'')*'/g, "''").replace(/--.*$/gm, '');
    expect(sectionA).not.toMatch(/\b(insert|update|delete|create|alter|drop|begin|commit)\b/i);
    expect(b.match(/^begin;$/gm)).toHaveLength(1);
    expect(b.match(/^commit;$/gm)).toHaveLength(1);
    expect(b.trim().endsWith('commit;')).toBe(true);
  });

  it('lists every live slug and inserts only the people we lack, switched off: Neeraja, Renima and Madhuri', () => {
    const live = committed.match(/^ {4}\(\d+, '[a-z0-9-]+'/gm);
    expect(live).toHaveLength(2 * bundle.therapists.length);
    const inserts = committed.match(/insert into public\.psychologists[\s\S]*?on conflict do nothing;/g);
    expect(inserts).toHaveLength(3);
    inserts.forEach((s) => {
      expect(s).toMatch(/\bfalse,\n/);
      expect(s).not.toMatch(/"user_id"/);
    });
  });

  it('quotes values safely', () => {
    expect(lit("O'Brien")).toBe("'O''Brien'");
    expect(lit(null)).toBe('null');
    expect(() => lit('a\u0000b')).toThrow();
    expect(typed('languages', [])).toBe("'{}'::text[]");
    expect(typed('languages', ["Ma'l"])).toBe("array['Ma''l']::text[]");
    expect(typed('individual_session_price', 749)).toBe('749::numeric');
    expect(() => typed('individual_session_price', '1; drop table x')).toThrow();
    expect(typed('is_active', false)).toBe('false');
  });
});
