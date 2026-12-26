/**
 * The bookings door stands in front of every route of the real server.js, and the paths it knows by
 * name are routes (story 2.3; utils/switchDoors.js).
 */
jest.setTimeout(60000);
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => require('./support/fakeSupabase.cjs').mockModule());

const { watchRoutes, routesOf } = require('./support/routeList.cjs');

const fake = require('./support/fakeSupabase.cjs');
const journey = require('./support/journeyApp.cjs');
const request = require('supertest');

let app;
let routes;
let doors;
beforeAll(() => {
  watchRoutes(require);
  app = require('./support/serverApp.cjs').loadServer(require);
  routes = routesOf(app);
  doors = require('../utils/switchDoors');
});

it('every route that changes something has the door before all of its own work', () => {
  const changing = routes.filter((r) => !['GET', 'HEAD'].includes(r.method));
  expect(changing.length).toBeGreaterThan(200);
  expect(changing.filter((r) => !r.chain.includes(doors.guard)).map((r) => `${r.method} ${r.path} (${r.at})`)).toEqual([]);
});

it('every path the door knows by name is a route', () => {
  const has = (method, at) => routes.some((r) => r.method === method && r.path === at);
  expect([...doors.PASSES, ...doors.JOBS_BY_HAND].filter((at) => !has('POST', at))).toEqual([]);
  expect([...doors.CHANGING_GETS].filter((at) => !has('GET', at))).toEqual([]);
});

it('the page of a client\'s packages adds a missing one only while the door is open', async () => {
  fake.reset({
    users: [{ id: 'u1', email: 'meera@example.test', role: 'client' }], clients: [{ id: 'c1', user_id: 'u1', first_name: 'Meera' }],
    packages: [{ id: 'p1', psychologist_id: 't1', package_type: 'package_4', session_count: 4, price: 4000 }], client_packages: [], psychologists: [{ id: 't1' }],
    sessions: [{ id: 's1', client_id: 'c1', psychologist_id: 't1', package_id: 'p1', status: 'booked', scheduled_date: '2027-01-10', created_at: '2027-01-01T00:00:00Z' }],
  });
  const look = async () => [(await request(app).get('/api/clients/packages').set('Authorization', `Bearer ${journey.tokenFor('u1', 'client')}`)).status, fake.rows('client_packages').length];
  const shut = jest.spyOn(doors, 'enter').mockReturnValue(null);
  expect(await look()).toEqual([200, 0]);
  shut.mockRestore();
  expect(await look()).toEqual([200, 1]);
  expect(doors.busy()).toBe(0);
});
