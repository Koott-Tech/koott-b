/**
 * A therapist reads, marks and deletes their own notices (story 5.9). They are written for the login
 * (psychologists.user_id), and the therapist signs in with psychologists.id.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const fake = require('./support/fakeSupabase.cjs');
const { call } = require('./support/manyRows.cjs');
const notices = require('../controllers/notificationController');

const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const MINE = id(1); const MY_LOGIN = id(2); const OTHER = id(3); const OTHER_LOGIN = id(4);
const user = { id: MINE, role: 'psychologist', email: 'nila@example.test' };
const row = (n, owner, more) => ({ id: id(n), user_id: owner, title: 'Session Rescheduled', message: 'Asha has rescheduled', is_read: false, created_at: `2026-12-0${n}T10:00:00Z`, ...more });
const left = () => fake.rows('notifications').map((n) => n.id).sort();

beforeAll(() => ['log', 'warn', 'error'].forEach((l) => jest.spyOn(console, l).mockImplementation(() => {})));
afterAll(() => jest.restoreAllMocks());
beforeEach(() => {
  fake.reset();
  fake.table('psychologists').push({ id: MINE, user_id: MY_LOGIN }, { id: OTHER, user_id: OTHER_LOGIN });
  fake.table('notifications').push(row(5, MY_LOGIN), row(6, MY_LOGIN), row(7, OTHER_LOGIN));
});

test('the list and the count hold my notices, and nobody else\'s', async () => {
  const list = await call(notices.getNotifications, { user, query: {} });
  expect(list.body.data.notifications.map((n) => [n.id, n.client_name])).toEqual([[id(6), 'Asha'], [id(5), 'Asha']]);
  expect((await call(notices.getUnreadCount, { user })).body.data.unread_count).toBe(2);
});

test('one is marked as read, then all; another therapist\'s cannot be', async () => {
  expect((await call(notices.markAsRead, { user, method: 'PUT', params: { notificationId: id(5) } })).statusCode).toBe(200);
  expect((await call(notices.markAsRead, { user, method: 'PUT', params: { notificationId: id(7) } })).statusCode).toBe(404);
  expect((await call(notices.markAllAsRead, { user, method: 'PUT' })).body.data.updated_count).toBe(1);
  expect(fake.rows('notifications').filter((n) => !n.is_read).map((n) => n.id)).toEqual([id(7)]);
});

test('my own is deleted, another therapist\'s stays', async () => {
  await call(notices.deleteNotification, { user, method: 'DELETE', params: { notificationId: id(5) } });
  await call(notices.deleteNotification, { user, method: 'DELETE', params: { notificationId: id(7) } });
  expect(left()).toEqual([id(6), id(7)]);
});

test('a notice without a text does not break the list', async () => {
  fake.table('notifications').push(row(8, MY_LOGIN, { message: null }));
  expect((await call(notices.getNotifications, { user, query: {} })).body.data.notifications[0]).toMatchObject({ id: id(8), client_name: null });
});

test('whose notices they are cannot be read: an error, not an empty list', async () => {
  fake.failNext('psychologists', 'select', { code: '57014', message: 'made up' });
  expect((await call(notices.getNotifications, { user, query: {} })).statusCode).toBe(500);
});
