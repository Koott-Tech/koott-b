/**
 * Tasks for Operations about a booking's messages (story 7.3). Told twice, it is one task.
 *
 *   tellNotKnown   koott-b was stopped while a booking email was going out: whether it arrived is not
 *                  known, so it is never sent again by itself
 *   tellNotDone    the session has begun, and somebody was not told of it, or it has no Meet link
 */
const NAMES = { client: 'the client', therapist: 'the therapist', staff: 'staff' };

async function task({ title, details, key }) {
  const { createTask } = require('../controllers/tasksController');
  const { teamByName } = require('../utils/people');
  await createTask({
    title,
    details: details.join('\n'),
    assignee_type: 'team',
    assignee_id: (await teamByName('Operations')).id,
    priority: 'high',
    deadline: new Date(Date.now() + 24 * 3600e3).toISOString(),
    auto_key: key,
  }, { type: 'system' }, { email: false });
}

const tellNotKnown = (sessionId, copies) => task({
  title: 'Please check: did this booking email arrive?',
  details: [
    `koott-b stopped while it was sending the booking email of session ${sessionId} to ${copies.map((who) => NAMES[who]).join(' and ')}.`,
    'It may have arrived. koott-b does not send it again by itself. Please look in the sent mail, or ask, before you send it.',
  ],
  key: `booking_email_not_known:${sessionId}:${copies.join('+')}`,
});

const tellNotDone = (sessionId, missing) => {
  const people = missing.filter((x) => NAMES[x]).map((who) => NAMES[who]);
  return task({
    title: 'Please call: a session has begun and something is missing',
    details: [
      `Session ${sessionId} has begun.`,
      ...(people.length ? [`koott-b could not tell ${people.join(' and ')} about the booking.`] : []),
      ...(missing.includes('link') ? ['It has no Google Meet link.'] : []),
      'koott-b does nothing more about it by itself. Please call them now.',
    ],
    key: `booking_not_done:${sessionId}`,
  });
};

module.exports = { tellNotDone, tellNotKnown };
