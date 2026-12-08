/**
 * Public sign-up (POST /auth/register/client) makes client accounts only.
 * Before this fix only admin/superadmin were refused, so anyone could send
 * role: "finance" (or hr, ops, psychologist, ...) and get a staff login.
 */

const fromCalls = [];
jest.mock('../config/supabase', () => ({
  supabaseAdmin: { from: (t) => { fromCalls.push(t); throw new Error('database must not be reached'); } },
  supabase: {},
}));

const { validateClientRegistration } = require('../utils/validation');
const { register } = require('../controllers/authController');

const runValidation = async (body) => {
  const req = { body };
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json() { return this; } };
  let passed = false;
  for (const step of validateClientRegistration) {
    if (typeof step.run === 'function') await step.run(req);
    else await step(req, res, () => { passed = true; });
  }
  return { passed, status: res.statusCode };
};

const base = { email: 'someone@example.com', password: 'Test12345!' };

describe('public registration role', () => {
  test.each(['client', undefined])('role %p passes validation', async (role) => {
    const body = role === undefined ? { ...base } : { ...base, role };
    expect((await runValidation(body)).passed).toBe(true);
  });

  test.each(['finance', 'hr', 'ops', 'psychologist', 'admin', 'superadmin', ['finance'], null])(
    'role %p is refused by validation',
    async (role) => {
      const r = await runValidation({ ...base, role });
      expect(r.passed).toBe(false);
      expect(r.status).toBe(400);
    }
  );

  test.each(['finance', 'hr', 'psychologist', 'admin'])(
    'controller refuses role %p even without the validator, before touching the database',
    async (role) => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      fromCalls.length = 0;
      await register({ body: { ...base, role } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(fromCalls).toHaveLength(0);
    }
  );
});
