/** Story 2.1: how many amounts from the old system koott-b shows otherwise, or does not trust. */
const { run } = require('../scripts/count-old-money');

const month = (m, more) => ({ year: 2026, month: m, snapshot_locked: false, total_revenue: '1000.00', total_company_commission: '400.00', total_doctor_wallet: '600.00', refund_total: '0.00', total_expenses: '0.00', net_profit: '400.00', payout_received: '600.00', completed_sessions: 1, ...more });
const MONTHS = [month(8), month(9, { snapshot_locked: true, total_company_commission: '0.00', total_doctor_wallet: '0.00', payout_received: '0.00', net_profit: '1000.00', refund_total: null }), month(10, { refund_total: null })];
const WORKED_OUT = { total_revenue: 1000, total_company_commission: 400, total_doctor_wallet: 600, refund_total: 0, total_expenses: 0, net_profit: 400, payout: 600, completed_sessions: 1 };

const count = async (api, months = MONTHS) => {
  const asked = [];
  class Client {
    on() {} async connect() {} async end() {}
    async query(sql) {
      asked.push(sql);
      if (/monthly_finance_dashboard/.test(sql)) return { rows: months };
      if (/count\(\*\)/.test(sql)) return { rows: [{ n: 3 }] };
      if (/commission_amount > h.session_amount/.test(sql)) return { rows: [{ id: 'too-large' }] };
      if (/<> s.psychologist_id/.test(sql)) return { rows: [{ id: 'moved-1' }, { id: 'moved-2' }] };
      if (/coalesce\(h.commission_amount, 0\) = 0/.test(sql)) return { rows: [{ id: 'all-1' }, { id: 'all-2' }] };
      return { rows: [] };
    }
  }
  const said = [];
  const code = await run({ argv: [], env: { KOOTT_ENV: 'local', DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/x' }, Client, api: () => api, out: (l) => said.push(l) });
  expect(asked[0]).toBe('begin transaction read only');
  expect(asked.filter((sql) => !/^(begin|select|rollback)/.test(sql))).toEqual([]);
  return { code, text: said.join('\n') };
};

test('it counts each kind, with ids, and names the months that differ, with both figures', async () => {
  const { code, text } = await count({ sessions: async () => 3, figures: async () => WORKED_OUT, shares: async () => [{ id: 'no-share' }] });
  expect(code).toBe(0);
  expect(text).toMatch(/^closed by hand: 1 of 3 past month\(s\) are locked: 2026-09$/m);
  expect(text).toMatch(/^refund total: 2 of 3 past month\(s\) have none/m);
  expect(text).toMatch(/^share too large: 1 .*: too-large$/m);
  expect(text).toMatch(/^moved after paid: 2 .*: moved-1, moved-2$/m);
  expect(text).toMatch(/^typed by hand: 0 /m);
  expect(text).toMatch(/^nothing for Koott: 2 session\(s\) not paid out yet give the therapist the whole amount: all-1, all-2$/m);
  expect(text).toMatch(/2026-09 \(locked\): total_company_commission 0 stored, 400 worked out; total_doctor_wallet 0 stored, 600 worked out; net_profit 1000 stored, 400 worked out; payout_received 0 stored, 600 worked out$/m);
  expect(text).toMatch(/^stored and worked out: 1 of 3 past month\(s\) differ/m);
  expect(text).toMatch(/^without a share: 1 held and paid .*: no-share$/m);
});

test.each([
  ['another database behind koott-b\'s settings', { sessions: async () => 4, figures: async () => WORKED_OUT }, /NOT COUNTED.*another database/],
  ['a failed read', { sessions: async () => { throw new Error('https://secret.example.invalid key=abc'); } }, /NOT COUNTED.*reading failed \(Error\)/],
])('%s is said, and is not a count of zero', async (_name, api, says) => {
  const { code, text } = await count(api);
  expect(code).toBe(1);
  expect(text).toMatch(says);
  expect(text).not.toMatch(/differ by a rupee|secret/);
});

test('sessions without a share are counted without a past month too, and a failure there is said', async () => {
  const api = { sessions: async () => 3, shares: async () => [] };
  expect(await count(api, [])).toMatchObject({ code: 0, text: expect.stringMatching(/there is no past month\nwithout a share: 0 /) });
  const { code, text } = await count({ ...api, shares: async () => { throw new Error('key=abc'); } }, []);
  expect([code, /^without a share: NOT COUNTED/m.test(text), /abc/.test(text)]).toEqual([1, true, false]);
});
