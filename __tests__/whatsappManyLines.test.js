/**
 * The readers of the WhatsApp record with more lines than one answer of the database holds (1,000):
 * the job whatsapp-record and the look-up of the last change (parallel AWS story 7.1).
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/pagedDatabase.cjs').mockModule());
const crypto = require('crypto');
const db = require('./support/pagedDatabase.cjs');
const { tidyRecord, claim } = require('../utils/whatsapp/record');

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const line = (more) => {
  const id = crypto.randomUUID();
  return { id, event: `session:501/SESSION_REMINDER/client/${id}`, message_type: 'SESSION_REMINDER', subject: 'session:501', recipient: 'client', starts_at: '2027-01-12T16:00', therapist_id: 't1', state: 'accepted', tries: 1, created_at: ago(1000), last_try_at: ago(1000), ...more };
};
const many = (count, more) => Array.from({ length: count }, (_, i) => line(more && more(i)));
beforeEach(() => ['log', 'info', 'warn', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {})));
afterEach(() => jest.restoreAllMocks());

test('the job: 1,250 stopped messages of 1,250 sessions are all marked, and each session is noted', async () => {
  const session = (i) => `0e2e0701-0000-4000-8000-${String(i).padStart(12, '0')}`;
  db.load({
    teams: [{ id: '0e2e0000-0000-4000-8000-000000000131', name: 'Operations' }], tasks: [],
    sessions: Array.from({ length: 1250 }, (_, i) => ({ id: session(i), whatsapp_error: null })),
    whatsapp_messages: [...many(1250, (i) => ({ subject: `session:${session(i)}`, state: 'sending', last_try_at: ago(6 * 60000) })), ...many(1250, () => ({ created_at: ago(91 * 864e5) })), ...many(5, () => ({ state: 'sending' }))],
  });
  expect(await tidyRecord()).toEqual({ success: true, notKnown: 1250 });
  expect(db.rows('sessions').filter((s) => s.whatsapp_error !== 'client: not known, it may have arrived')).toEqual([]);
  expect(db.rows('whatsapp_messages').map((l) => l.state).sort()).toEqual([...Array(1250).fill('not_known'), ...Array(5).fill('sending')]);
});

test('the last change is found behind 1,250 later lines', async () => {
  // The newer of the two comes last by id, on the second page; the older one first.
  const change = (id, day, created_at) => line({ id, message_type: 'RESCHEDULED', event: `session:501/RESCHEDULED/client/2027-01-${day}T16:00/t1/after/start`, starts_at: `2027-01-${day}T16:00`, created_at });
  const older = change('00000000-0000-4000-8000-000000000000', '14', ago(120000));
  const moved = change('ffffffff-ffff-4fff-bfff-ffffffffffff', '13', ago(60000));
  db.load({ sessions: [], whatsapp_messages: [older, moved, ...many(1250)] });
  const { id } = await claim({ type: 'RESCHEDULED', subject: 'session:501', recipient: 'client', change: true, starts_at: '2027-01-12T16:00', therapist_id: 't1' }, 'interakt');
  expect(db.rows('whatsapp_messages').find((l) => l.id === id).event).toBe(`session:501/RESCHEDULED/client/2027-01-12T16:00/t1/after/${moved.id}`);
});
