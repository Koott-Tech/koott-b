const { loadFooter, validateFooter, countLinks, productionRefusal } = require('../footerData');

describe('site footer default JSON', () => {
  test('committed JSON loads and validates', () => {
    const f = loadFooter();
    expect(f.columns.length).toBeGreaterThan(0);
    expect(countLinks(f)).toBeGreaterThan(0);
  });
  test('rejects malformed footers', () => {
    expect(() => validateFooter(null)).toThrow();
    expect(() => validateFooter({ columns: [] })).toThrow(/empty/);
    expect(() => validateFooter({ columns: [{ links: [{ label: 'x' }] }] })).toThrow(/href/);
  });
});

describe('production guard', () => {
  test('refuses production refs in env or args', () => {
    expect(productionRefusal([], { SUPABASE_URL: 'https://radviiokxmrzwzwxxssd.supabase.co' })).toMatch(/production/);
    expect(productionRefusal(['--ref', 'iylutfwntoqcnqnjdnnp'], {})).toMatch(/production/);
  });
  test('allows local and demo', () => {
    expect(productionRefusal([], { SUPABASE_URL: 'http://127.0.0.1:54321' })).toBeNull();
    expect(productionRefusal([], { SUPABASE_URL: 'https://pbbvlopspprdjmqsksrw.supabase.co' })).toBeNull();
  });
});
