/**
 * A client who signs up (POST /auth/register/client): the team gets the mail about it. It never did: the
 * code used a name of another block, and the error was only logged.
 */
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());
const mockTell = jest.fn(async () => true);
jest.mock('../utils/emailService', () => ({ sendNewUserRegistrationNotification: (...a) => mockTell(...a) }));

const journey = require('./support/journeyApp.cjs');
journey.setTestEnv();
process.env.COMPANY_ADMIN_EMAIL = 'team@e2e.test';
const fake = require('./support/fakeSupabase.cjs');
const { register } = require('../controllers/authController');

const signUp = async (body = {}) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, cookie() { return this; }, setHeader() {}, getHeader() {}, append() { return this; } };
  await register({ body: { email: 'new@e2e.test', password: 'a-made-up-Long-one-73', role: 'client', ...body }, headers: {}, cookies: {}, get: () => undefined }, res);
  return res;
};

describe('a client signs up', () => {
  beforeEach(() => { fake.reset({ users: [], clients: [], psychologists: [] }); mockTell.mockClear(); });

  it('one mail to the team, with the name, the number and both ids', async () => {
    const res = await signUp({ first_name: 'Test Client', phone_number: '+919999999999', child_name: 'Test Child', child_age: 9 });
    expect([res.statusCode, res.body?.message]).toEqual([201, expect.any(String)]);
    expect(mockTell).toHaveBeenCalledTimes(1);
    const [client] = fake.rows('clients');
    expect(mockTell.mock.calls[0][0]).toMatchObject({
      email: 'new@e2e.test', role: 'client', firstName: 'Test Client', phone: '+919999999999', childName: 'Test Child', childAge: 9,
      userId: fake.rows('users')[0].id, clientId: client.id,
    });
    expect(mockTell.mock.calls[0][0].to).toContain('team@e2e.test');
  });

  it('without a name the mail does not call the client "Pending"', async () => {
    await signUp();
    expect(mockTell.mock.calls[0][0]).toMatchObject({ firstName: '', childName: '', childAge: undefined });
    expect(JSON.stringify(mockTell.mock.calls)).not.toMatch(/Pending/);
  });

  it('a mail server that never answers, or refuses, keeps nobody waiting', async () => {
    mockTell.mockImplementationOnce(() => new Promise(() => {}));
    expect((await signUp()).statusCode).toBeLessThan(300);
    mockTell.mockRejectedValueOnce(new Error('refused'));
    expect((await signUp({ email: 'second@e2e.test' })).statusCode).toBeLessThan(300);
  });
});
