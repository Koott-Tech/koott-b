/**
 * Tells therapists that their Google Calendar closed days in Koott (story 5.12), and Operations when a
 * client is still booked on one. The calendar sync writes each closed day down in calendar_closed_days;
 * the job closed-day-notices comes here every 5 minutes. The words are in utils/closedDayWords.js.
 *
 * Every message, and every decision not to send one, is a row of calendar_closed_notices:
 *   soon      after an event closed days: once, and again only when it closes a day outside those told,
 *             or when a day it closed since has a session nobody was told about. An event that repeats
 *             speaks again only for such a session.
 *   evening   18:00 to 21:00 on the day before the event's first closed day, if it is still closed
 *             (after a move also before the first of its old days)
 *   start     no message: a task about sessions on days closed when a calendar was first read; another
 *             one when it is connected anew and that closes further days with sessions
 *   skipped   nothing goes to the therapist: they take no bookings (whoTakesBookings), or the event was
 *             there when the calendar was first read (then only the evening message comes)
 *
 * Nothing is sent twice, over all programs and restarts. The row is unique, so one program makes it.
 * Then the notice in the app (its id is the row's), the task (its auto_key names the row) and the email,
 * each written down when done:
 *   claimed_by, claimed_at   the program at work on it; claimed_at empty: free. One that stopped is taken
 *                            over after CLAIM_MS, and goes on where it stopped
 *   sending_at               the mail server has it. Without an answer it may have arrived: never again
 *   failed_at                with sending_at empty it certainly did not leave: tried again until the day
 *                            begins, each time after a longer wait, at most an hour
 *
 * Rows go 90 days after their day, also when the calendar is no longer connected. The message about an
 * event that still closes days stays as long as those do: one that repeats would be told as new again.
 *
 * `now` is the only clock, so a test can move the time.
 */
const { randomUUID } = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { fetchAll } = require('../utils/fetchAll');
const { schemaReady } = require('../utils/schemaReady');
const { teamByName } = require('../utils/people');
const { isAssessmentAccount } = require('../utils/shownOnSite');
const { todayIst, addDaysYmd, istParts, istWallTime } = require('../utils/istDate');
const { bookedAndBlocked, hourOf, isBlocked } = require('../utils/dayHours');
const { closedDayMessage, closedDaysTask } = require('../utils/closedDayWords');

const DAYS = 'calendar_closed_days';
const NOTICES = 'calendar_closed_notices';
const KEEP_DAYS = 90;
const HOUR = 3600 * 1000;
const CLAIM_MS = 10 * 60 * 1000;
const [EVENING_FROM, EVENING_UNTIL] = [18, 21];
const BOOKED = { sessions: ['booked', 'rescheduled', 'confirmed'], assessment_sessions: ['booked', 'reserved', 'rescheduled', 'reschedule_requested'] };

const latest = (days) => [...days].sort().pop();
const since = (now, at) => now - Date.parse(at);

/* ---------------------------------------------------------------- what is known */

/** The ids of those who are told (criterion 9). */
async function whoTakesBookings(therapists) {
  const left = new Set((await fetchAll(() => supabaseAdmin.from('staff_profiles').select('id, person_id')
    .eq('person_type', 'psychologist').not('offboarded_at', 'is', null).order('id'))).map((p) => p.person_id));
  return new Set(therapists.filter((t) => t.is_active !== false && t.shown_on_site === true && !left.has(t.id)
    && t.id !== env.ASSESSMENT_PSYCHOLOGIST_ID && !isAssessmentAccount(t)).map((t) => t.id));
}

/** The sessions and assessments still to come from today on. */
async function bookedFrom(psychologistId, today, now) {
  const parts = await Promise.all(Object.entries(BOOKED).map(([table, statuses]) => fetchAll(() => supabaseAdmin
    .from(table).select('id, scheduled_date, scheduled_time')
    .eq('psychologist_id', psychologistId).in('status', statuses).gte('scheduled_date', today).order('id'))));
  return parts.flat().filter((s) => !s.scheduled_time || istWallTime(s.scheduled_date, s.scheduled_time) > now);
}

/** Has the day an hour that a client can book? */
async function isOpen(psychologistId, date) {
  const [{ data, error }, { booked, blocks }] = await Promise.all([
    supabaseAdmin.from('availability').select('time_slots, is_available').eq('psychologist_id', psychologistId).eq('date', date),
    bookedAndBlocked(psychologistId, { from: date, to: date }),
  ]);
  if (error) throw error;
  return (data || []).some((d) => d.is_available !== false && (d.time_slots || []).map(hourOf)
    .some((hour) => hour && !booked.get(date)?.has(hour) && !isBlocked(blocks, date, hour)));
}

/**
 * The closed days by event, in order. Several events that closed a day together have a code of their own
 * and one day; the same ones may close another day, which is told by itself. An event made to repeat
 * later keeps its first rows, which say it does not: one row that says so is enough.
 */
function byEvent(rows) {
  const groups = new Map();
  rows.forEach((row) => {
    const own = row.several && !row.repeats;
    const key = own ? `${row.event_code} ${row.closed_date}` : row.event_code;
    if (!groups.has(key)) groups.set(key, { code: row.event_code, repeats: row.repeats, several: row.several, onlyDay: own ? row.closed_date : null, rows: [] });
    const group = groups.get(key);
    group.rows.push(row);
    group.repeats = group.repeats || row.repeats;
  });
  return [...groups.values()];
}

const soonOf = (notices, event) => notices.filter((n) => n.kind === 'soon' && n.event_code === event.code && (!event.onlyDay || n.first_day === event.onlyDay));

/** Does the event still cover the day? When it is moved or made shorter, all its rows get its new days. */
const covers = (row) => row.first_day <= row.closed_date && row.closed_date <= row.last_day;
const isTold = (told, row) => told.some((n) => n.first_day <= row.closed_date && row.closed_date <= (n.until_day || n.last_day));

/** A last day that the event takes in part, and that is not in Koott yet: it may close later, and is no news then. */
const untilDay = (row, last, today) => (covers(row) && row.ends_on > addDaysYmd(today, env.CALENDAR_SYNC_DAYS) ? latest([row.ends_on, last]) : last);

/** `day`, or the next one that no such row is about: the same for every program that sees the same rows. */
function freeDay(notices, kind, code, day) {
  let about = day;
  while (notices.some((n) => n.kind === kind && n.event_code === code && n.about_day === about)) about = addDaysYmd(about, 1);
  return about;
}

/* ---------------------------------------------------------------- what is due */

function soonDue(event, notices, sessionsOn, today) {
  const coming = event.rows.filter((r) => r.closed_date >= today);
  const loud = coming.filter((r) => !r.quiet);
  const told = soonOf(notices, event);
  // Days from before it was moved are named only when it closed no others and nothing was told yet.
  const rows = told.length || loud.some(covers) ? loud.filter(covers) : loud;
  if (!loud.length) return null;
  const about = (row, sessionRows) => {
    const same = covers(row) ? coming.filter((r) => covers(r) && row.first_day <= r.closed_date && r.closed_date <= row.last_day) : rows.includes(row) ? rows : [row];
    const last = covers(row) ? row.last_day : latest(same.map((r) => r.closed_date));
    return { first_day: same[0].closed_date, last_day: last, until_day: untilDay(row, last, today), sessions: (sessionRows || same).flatMap(sessionsOn) };
  };
  const fresh = event.repeats && told.length ? null : rows.find((r) => !isTold(told, r));
  const lastTold = Math.max(...told.map((n) => Date.parse(n.created_at)));
  // Also on a day it closed and left again before this job ran: that day is still closed.
  const withNew = loud.filter((r) => Date.parse(r.closed_at) > lastTold && sessionsOn(r).length);
  if (fresh) {
    const days = about(fresh);
    days.sessions = [...new Set([...days.sessions, ...withNew.filter((r) => !covers(r)).flatMap(sessionsOn)])];
    return { ...days, about_day: freeDay(notices, 'soon', event.code, days.last_day) };
  }
  if (!withNew.length) return null;
  return { ...about(withNew.find(covers) || withNew[0], withNew), about_day: freeDay(notices, 'soon', event.code, latest(loud.map((r) => r.closed_date))) };
}

/**
 * The first days of an event that does not repeat, each with the last day closed after it: one for the
 * days it closes, and one for those it closed before it was moved. Days that follow each other, or that
 * the event had or was told with together, have one first day.
 */
function firstDays(event, told) {
  const chains = [];
  event.rows.forEach((row) => {
    const chain = chains[chains.length - 1];
    const before = chain?.[chain.length - 1].closed_date;
    const together = chain && (addDaysYmd(before, 1) === row.closed_date || (covers(row) && row.first_day <= before)
      || told.some((n) => n.first_day <= before && row.closed_date <= n.last_day));
    if (together) chain.push(row); else chains.push([row]);
  });
  return chains.map((chain) => {
    const end = chain[chain.length - 1];
    return { code: event.code, date: chain[0].closed_date, last: covers(end) ? end.last_day : end.closed_date };
  });
}

/* ---------------------------------------------------------------- one therapist */

/** Changes a notice's row while it is still ours, and with `unsent` while no email was handed over; false when not. */
async function change(id, me, patch, { unsent = false } = {}) {
  let query = supabaseAdmin.from(NOTICES).update(patch).eq('id', id).eq('claimed_by', me);
  if (unsent) query = query.is('sending_at', null).is('sent_at', null);
  const { data, error } = await query.select('id');
  if (error) throw error;
  return (data || []).length > 0;
}

/** One run for one therapist. What fails is counted in `run`, and does not stop what comes after it. */
async function forTherapist(therapist, told, run) {
  const { now, today, me } = run;
  const at = now.toISOString();
  const mine = (table) => () => supabaseAdmin.from(table).select('*').eq('psychologist_id', therapist.id);
  const [allRows, notices] = await Promise.all([
    fetchAll(() => mine(DAYS)().order('closed_date').order('event_code'), { key: ['closed_date', 'event_code'] }),
    fetchAll(() => mine(NOTICES)().order('id')),
  ]);
  if (!allRows.length && !notices.length) return;
  const before = addDaysYmd(today, -KEEP_DAYS);
  const rows = allRows.filter((r) => r.closed_date >= before);
  const booked = await bookedFrom(therapist.id, today, now);
  const events = byEvent(rows);
  const named = new Set(notices.flatMap((n) => n.session_ids || []));
  const sessionsOn = (row) => booked.filter((s) => s.scheduled_date === row.closed_date && !named.has(s.id));

  const step = async (what, work) => {
    try { return await work(); } catch (err) {
      run.failures += 1;
      logger.error({ event: 'closed-days.failed', what, psychologistId: therapist.id, err }, 'A step of the closed day notices failed; it is tried again');
      return null;
    }
  };

  const stillClosed = async (some) => {
    const open = await Promise.all(some.map((r) => isOpen(therapist.id, r.closed_date)));
    return some.filter((r, i) => !open[i]);
  };

  await step('tidy up', async () => {
    const gone = notices.filter((n) => n.about_day < before && !rows.some((r) => r.event_code === n.event_code)).map((n) => n.id).slice(0, 200);
    const done = await Promise.all([
      rows.length < allRows.length && supabaseAdmin.from(DAYS).delete().eq('psychologist_id', therapist.id).lt('closed_date', before),
      gone.length && supabaseAdmin.from(NOTICES).delete().in('id', gone),
    ]);
    const failed = done.find((d) => d?.error);
    if (failed) throw failed.error;
  });

  // ── the notice, the task and the email of one row ──
  const wants = (row) => {
    const message = told && !row.skipped && row.kind !== 'start';
    const lastDay = row.kind === 'evening' ? row.about_day : row.last_day;
    const inTime = row.kind === 'evening' ? row.about_day > today : row.failed_at ? row.first_day > today : lastDay >= today;
    const waited = !row.failed_at || since(now, row.failed_at) >= Math.min(HOUR, Date.parse(row.failed_at) - Date.parse(row.created_at));
    return {
      notice: message && !row.notice_at && Boolean(therapist.user_id) && lastDay >= today,
      task: !row.task_at && (row.session_ids || []).length > 0,
      email: message && !row.sent_at && !row.sending_at && inTime && waited && Boolean(therapist.email) && !/\.invalid$/i.test(therapist.email),
    };
  };

  const finish = async (row) => {
    const want = wants(row);
    const sessions = booked.filter((s) => (row.session_ids || []).includes(s.id));
    const event = events.find((e) => e.code === row.event_code) || {};
    const mail = want.notice || want.email ? closedDayMessage({
      firstName: therapist.first_name, kind: row.kind, firstDay: row.first_day, lastDay: row.last_day, several: event.several, repeats: event.repeats, sessions,
    }) : null;

    if (want.notice) await step('notice', async () => {
      const { error } = await supabaseAdmin.from('notifications').insert([{
        id: row.id, user_id: therapist.user_id, user_role: 'psychologist', type: 'info', title: mail.title, message: mail.text, is_read: false, created_at: at,
      }]);
      if (error && error.code !== '23505') throw error; // 23505: it was made, and the program stopped before it said so
      await change(row.id, me, { notice_at: at });
    });

    if (want.task) await step('task', async () => {
      if (sessions.length) { // none: moved or cancelled meanwhile, so there is nothing to ask
        const { createTask } = require('../controllers/tasksController');
        const name = `${therapist.first_name || ''} ${therapist.last_name || ''}`.trim() || 'Therapist without a name';
        const days = row.kind === 'start'
          ? [...new Set(sessions.map((s) => s.scheduled_date))].sort().map((d) => ({ first: d, last: d }))
          : [{ first: row.first_day, last: row.last_day }, ...sessions.map((s) => s.scheduled_date).filter((d, i, all) => all.indexOf(d) === i && (d < row.first_day || d > row.last_day)).sort().map((d) => ({ first: d, last: d }))];
        const begins = sessions.map((s) => istWallTime(s.scheduled_date, s.scheduled_time).getTime());
        await createTask({
          ...closedDaysTask({ name, days, sessions }),
          assignee_type: 'team', assignee_id: (await run.operations()).id, priority: 'high',
          deadline: new Date(Math.max(now.getTime(), Math.min(now.getTime() + 24 * HOUR, ...begins))).toISOString(), deadline_has_time: true,
          link_type: 'therapist', link_id: therapist.id, link_label: name,
          auto_key: `closed-days:${row.id}`,
        }, { type: 'system' });
      }
      await change(row.id, me, { task_at: at });
    });

    if (want.email) await step('email', async () => {
      if (!(await change(row.id, me, { sending_at: at, failed_at: null }, { unsent: true }))) return;
      try {
        await require('../utils/emailService').sendCustomEmail({
          to: therapist.email, subject: mail.title, text: `${mail.text}\n\n${mail.link}`, html: mail.html, about: { kind: 'Closed day message', id: row.id },
        });
      } catch (err) {
        const again = err?.notSent === true;
        run.unsent += 1;
        logger.warn({ event: 'closed-days.email-not-sent', id: row.id, again, err }, again ? 'A closed day message did not leave; it is tried again' : 'A closed day message may have arrived; it is not sent again');
        await change(row.id, me, { failed_at: at, ...(again ? { sending_at: null } : {}) });
        return;
      }
      run.sent += 1;
      await change(row.id, me, { sent_at: at });
    });

    await step('release', () => change(row.id, me, { claimed_at: null }));
  };

  /** Writes the decision down; the program that could does the rest. Known from here on in either case. */
  const decide = async (values, sessions = [], { create = true } = {}) => {
    const row = {
      id: randomUUID(), psychologist_id: therapist.id, session_ids: [...new Set(sessions.map((s) => s.id))], skipped: false,
      created_at: at, claimed_by: me, claimed_at: at, ...values,
    };
    const { error } = await supabaseAdmin.from(NOTICES).insert([row]);
    if (error && error.code !== '23505') throw error;
    notices.push(row);
    row.session_ids.forEach((id) => named.add(id));
    if (!error && create) await finish(row);
  };

  // ── first what an earlier run did not finish ──
  for (const row of [...notices]) {
    await step('take over', async () => {
      const free = !row.claimed_at || since(now, row.claimed_at) > CLAIM_MS;
      if (row.sending_at && !row.sent_at && !row.failed_at && since(now, row.sending_at) > CLAIM_MS && await change(row.id, row.claimed_by, { failed_at: at })) {
        row.failed_at = at;
        logger.warn({ event: 'closed-days.email-cut-off', id: row.id }, 'A closed day message was cut off while it was sent; it may have arrived, so it is not sent again');
      }
      if (!free || !Object.values(wants(row)).some(Boolean)) return;
      if (row.kind === 'evening' && await isOpen(therapist.id, row.about_day)) return;
      if (await change(row.id, row.claimed_by, { claimed_by: me, claimed_at: at }, { unsent: !row.sending_at })) await finish(row);
    });
  }

  // ── events that were there when the calendar was first read: known, not told ──
  for (const event of events) {
    const quiet = event.rows.filter((r) => r.quiet);
    const known = soonOf(notices, event);
    if (quiet.length && (!known.length || (!event.repeats && quiet.some((r) => r.closed_date >= today && !isTold(known, r))))) {
      const last = latest(quiet.flatMap((r) => [r.closed_date, r.last_day]));
      const about = freeDay(notices, 'soon', event.code, last);
      // As old as the reading, so that a day closed after it is seen as new.
      const read = new Date(Math.max(...quiet.map((r) => Date.parse(r.closed_at)))).toISOString();
      await step('start', () => decide({ event_code: event.code, kind: 'soon', about_day: about, first_day: quiet[0].closed_date, last_day: last, until_day: untilDay(quiet[quiet.length - 1], last, today), skipped: true, created_at: read }, [], { create: false }));
    }
  }
  // Only days closed since the last such task: a session that staff book on a closed day makes none.
  const lastStart = Math.max(0, ...notices.filter((n) => n.kind === 'start').map((n) => Date.parse(n.created_at)));
  const atStart = await step('start', () => stillClosed(rows.filter((r) => r.quiet && r.closed_date >= today && Date.parse(r.closed_at) > lastStart && sessionsOn(r).length))) || [];
  if (atStart.length) {
    await step('start', () => decide(
      { event_code: 'start', kind: 'start', about_day: freeDay(notices, 'start', 'start', today), first_day: atStart[0].closed_date, last_day: latest(atStart.map((r) => r.closed_date)), skipped: !told },
      atStart.flatMap(sessionsOn),
    ));
  }

  // ── soon after the event ──
  for (const event of events) {
    // A day that the event left and that somebody opened again is no closed day any more.
    const left = event.rows.filter((r) => !covers(r) && !r.quiet && r.closed_date >= today && sessionsOn(r).length);
    const closed = await step('look at the days', () => stillClosed(left));
    if (!closed) continue; // it could not be read: the next run
    const due = soonDue({ ...event, rows: event.rows.filter((r) => !left.includes(r) || closed.includes(r)) }, notices, sessionsOn, today);
    if (due) {
      const { sessions, ...days } = due;
      await step('soon', () => decide({ event_code: event.code, kind: 'soon', ...days, skipped: !told }, sessions));
    }
  }

  // ── the evening before ──
  const tomorrow = addDaysYmd(today, 1);
  const firsts = events.filter((e) => !e.repeats).flatMap((e) => firstDays(e, soonOf(notices, e)));
  const evening = ({ code, date, last }, skipped) => decide({ event_code: code, kind: 'evening', about_day: date, first_day: date, last_day: last, skipped });
  const decided = (date) => notices.some((n) => n.kind === 'evening' && n.about_day === date);
  if (!told) {
    // Decided at once: shown on the site again before that evening, they still hear nothing about it.
    for (const e of firsts) if (e.date >= tomorrow && !decided(e.date)) await step('evening', () => evening(e, true));
    return;
  }
  const { hour } = istParts(now);
  const closing = firsts.filter((e) => e.date === tomorrow);
  if (hour < EVENING_FROM || hour >= EVENING_UNTIL || !closing.length || decided(tomorrow)) return;
  const justTold = notices.some((n) => n.kind === 'soon' && !n.skipped && n.first_day <= tomorrow && tomorrow <= n.last_day && since(now, n.created_at) < 24 * HOUR && closing.some((e) => e.code === n.event_code));
  if (!justTold) await step('evening', async () => { if (!(await isOpen(therapist.id, tomorrow))) await evening(closing[0], false); });
}

let saidMissing = false;

async function sendClosedDayNotices({ now = new Date() } = {}) {
  if (!(await schemaReady(DAYS, 'closed_date', { strict: true })) || !(await schemaReady(NOTICES, 'id', { strict: true }))) {
    if (!saidMissing) logger.warn({ event: 'closed-days.no-tables' }, 'Closed days are not told: this database has no tables for them yet');
    saidMissing = true;
    return { success: true, reason: 'no-tables' };
  }
  let operations = null;
  const run = {
    now, today: todayIst(now), me: randomUUID(), failures: 0, sent: 0, unsent: 0,
    operations: async () => { operations = operations || await teamByName('Operations'); return operations; },
  };
  const therapists = await fetchAll(() => supabaseAdmin.from('psychologists')
    .select('id, user_id, first_name, last_name, email, is_active, shown_on_site').order('id'));
  const takesBookings = await whoTakesBookings(therapists);
  for (const therapist of therapists) {
    try {
      await forTherapist(therapist, takesBookings.has(therapist.id), run);
    } catch (err) {
      run.failures += 1;
      logger.error({ event: 'closed-days.failed', psychologistId: therapist.id, err }, 'The closed days of a therapist could not be looked at; the next run does');
    }
  }
  return { success: run.failures === 0, sent: run.sent, unsent: run.unsent, failures: run.failures };
}

module.exports = { sendClosedDayNotices };
