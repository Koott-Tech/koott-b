/**
 * The daily booking report (story 5.3, criteria 3 and 4; production d5eeb6d): one email at 00:00 India
 * time with an Excel file of two tabs, grouped by therapist and without a client's name.
 *
 *   Daily bookings        the bookings still going ahead on the day that starts
 *   Yesterday's sessions  every session scheduled for the day before, with what it was marked as. By
 *                         its scheduled date: one marked completed a day late stays on its own day
 *
 * The rows are the admin list's: free assessments have their own page there and are not in it.
 *
 * Once a date, over all programs and restarts: the date's row in daily_report_sends (0071).
 *   claimed          a program is making it; one that stopped before sending is taken over after CLAIM_MS
 *   sending_at       it is with the mail server. If no answer came it may have arrived, so it is never
 *                    sent again by itself: the alert address is told
 *   failed_at        it did not leave (sending_at empty: the next run sends it), or nobody knows
 *   sent_at          done
 * The job runs at midnight and once when the worker starts, which sends a night that was missed.
 * Every 10 minutes checkDailyBookingReport() looks whether today's was cut off or never begun: a program
 * that was stopped and is back at once finds the date still claimed. It leaves alone what failed or was sent.
 * Who gets it, and who is told of a failure: DAILY_REPORT_RECIPIENTS, DAILY_REPORT_ALERT_RECIPIENTS.
 */
const { randomUUID } = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const logger = require('../utils/logger');
const { redactText } = require('../utils/redact');
const { escapeHtml } = require('../utils/escapeHtml');
const { fetchAll } = require('../utils/fetchAll');
const { todayIst, addDaysYmd } = require('../utils/istDate');
const { attachSessionMinutes } = require('../utils/attachSessionMinutes');
const { workbook, XLSX_TYPE } = require('../utils/xlsx');

const TABLE = 'daily_report_sends';
const readers = () => env.DAILY_REPORT_RECIPIENTS || [];
const CLAIM_MS = 10 * 60 * 1000;
const ACTIVE = ['booked', 'pending', 'rescheduled', 'reschedule_requested', 'confirmed', 'scheduled', 'upcoming'];
const UNMATCHED = 'Unassigned (therapist not matched)';

const lower = (status) => String(status || '').toLowerCase();
const isHeld = (s) => lower(s.status) === 'completed';
const isUnmarked = (s) => !lower(s.status) || ACTIVE.includes(lower(s.status));

function statusLabel(status) {
  const s = lower(status);
  if (s === 'completed') return 'Completed';
  if (['no_show', 'no-show', 'noshow'].includes(s)) return 'No show';
  if (['cancelled', 'canceled'].includes(s)) return 'Cancelled';
  if (s === 'rescheduled') return 'Rescheduled';
  if (s === 'refunded') return 'Refunded';
  if (!s) return 'Not recorded';
  return `Not marked (${s.replace(/_/g, ' ')})`;
}

const timeText = (time) => (time ? String(time).slice(0, 5) : 'Not recorded');
function minutesText(m) {
  if (!m) return 'Not recorded';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`;
}
const typeText = (type) => (type ? `${type[0].toUpperCase()}${type.slice(1).replace(/_/g, ' ')}` : 'Not recorded');
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function byTherapist(sessions, names) {
  const groups = new Map();
  for (const s of sessions) {
    const key = names.has(s.psychologist_id) ? s.psychologist_id : '';
    if (!groups.has(key)) groups.set(key, { name: names.get(key) || UNMATCHED, slots: [] });
    groups.get(key).slots.push(s);
  }
  return [...groups.values()]
    .map((g) => ({ ...g, slots: g.slots.sort((a, b) => String(a.scheduled_time || '').localeCompare(String(b.scheduled_time || ''))) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function gather(date) {
  const yesterday = addDaysYmd(date, -1);
  const ofDay = (day) => fetchAll(() => supabaseAdmin
    .from('sessions')
    .select('id, psychologist_id, scheduled_date, scheduled_time, session_type, status, package_id, duration_minutes')
    .eq('scheduled_date', day)
    .neq('session_type', 'free_assessment')
    .order('id'));
  const [all, past, therapists] = await Promise.all([
    ofDay(date),
    ofDay(yesterday),
    fetchAll(() => supabaseAdmin.from('psychologists').select('id, first_name, last_name').order('id')),
  ]);
  const today = all.filter((s) => ACTIVE.includes(lower(s.status)));
  await attachSessionMinutes([...today, ...past], { strict: true });
  const names = new Map(therapists.map((t) => [t.id, `${t.first_name || ''} ${t.last_name || ''}`.trim().replace(/\s+/g, ' ') || 'Therapist without a name']));
  return {
    date,
    yesterday,
    today: { total: today.length, groups: byTherapist(today, names) },
    past: { total: past.length, groups: byTherapist(past, names), held: past.filter(isHeld).length, unmarked: past.filter(isUnmarked).length },
  };
}

const STYLES = {
  title: { size: 16, bold: true },
  text: { size: 11 },
  therapist: { size: 12, bold: true, color: 'FFFFFF', fill: '244C43' },
  head: { size: 11, bold: true, fill: 'E8EFEB' },
  foot: { size: 10, italic: true },
};

/** One tab, laid out as production's. */
function tab({ name, title, date, total, groups, empty, foot, columns, summaryOf }) {
  const line = (text, style = 'text') => ({ cells: [{ text, style }] });
  const rows = [null, line(title, 'title'), line(`${date} · All times IST`), line(total), null];
  if (!groups.length) rows.push(line(empty), null);
  for (const g of groups) {
    rows.push({ height: 24, cells: columns.map((c, i) => ({ style: 'therapist', text: i === 0 ? g.name : i === columns.length - 1 ? summaryOf(g.slots) : undefined })) });
    rows.push({ cells: columns.map((c) => ({ text: c.head, style: 'head' })) });
    g.slots.forEach((s) => rows.push({ cells: columns.map((c) => ({ text: c.value(s), style: 'text' })) }));
    rows.push(null);
  }
  foot.forEach((text) => rows.push(line(text, 'foot')));
  return { name, widths: columns.map((c) => c.width), rows };
}

function toExcel({ date, yesterday, today, past }) {
  const columns = [
    { head: 'Time (IST)', width: 36, value: (s) => timeText(s.scheduled_time) },
    { head: 'Duration', width: 16, value: (s) => minutesText(s.session_minutes) },
    { head: 'Session type', width: 18, value: (s) => typeText(s.session_type) },
  ];
  const source = 'Source: Koott live booking records';
  return workbook([
    tab({
      name: 'Daily bookings',
      title: 'Daily booked slots',
      date,
      total: `${count(today.total, 'booking')} across ${count(today.groups.length, 'therapist')}`,
      groups: today.groups,
      empty: 'No booked slots recorded.',
      foot: [source],
      columns,
      summaryOf: (slots) => count(slots.length, 'booked slot'),
    }),
    tab({
      name: "Yesterday's sessions",
      title: "Yesterday's booked slots",
      date: yesterday,
      total: `${count(past.total, 'slot')} across ${count(past.groups.length, 'therapist')} — ${past.held} marked completed, ${past.unmarked} not marked`,
      groups: past.groups,
      empty: 'No slots were scheduled on this date.',
      foot: [source, 'Every slot scheduled on this date with what it was marked as. A session marked completed on this date but scheduled earlier belongs to its own date, not this one.'],
      columns: [...columns, { head: 'Status', width: 22, value: (s) => statusLabel(s.status) }],
      summaryOf: (slots) => `${slots.filter(isHeld).length} of ${slots.length} held`,
    }),
  ], STYLES);
}

function toEmail(report) {
  const { date, yesterday, today, past } = report;
  const lines = [
    `Booked for ${date}: ${count(today.total, 'slot')} across ${count(today.groups.length, 'therapist')}.`,
    `Scheduled on ${yesterday}: ${count(past.total, 'slot')} across ${count(past.groups.length, 'therapist')} — ${past.held} marked completed.`,
    'Full therapist and slot details are in the attached Excel (2 tabs). All times IST.',
  ];
  return {
    to: readers(),
    subject: `Koott daily report — ${date} (IST)`,
    text: lines.join('\n\n'),
    html: `<div style="font-family:Arial,sans-serif;color:#24352f"><h2>Koott daily report</h2>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}</div>`,
    attachments: [{ filename: `koott-daily-report-${date}.xlsx`, content: toExcel(report), contentType: XLSX_TYPE }],
  };
}

const UNCLEAR = 'The mail server gave no clear answer, so the report may have arrived. It is not sent again by itself, so that nobody gets it twice. Please check with its readers.';
const AGAIN = 'It is sent when the worker starts again today, or with: node worker.js --run daily-booking-report';
/** What the alert says, by what happened. */
const ALERTS = {
  cutOff: (date) => [`The daily booking report for ${date} (IST) was cut off while it was being sent.`, UNCLEAR],
  refused: (date, refused) => [`The daily booking report for ${date} (IST) was sent, but the mail server refused ${count(refused, 'address', 'addresses')} in DAILY_REPORT_RECIPIENTS.`, 'Please check the setting.'],
  failed: (date, why, unclear) => [`The daily booking report for ${date} (IST) ${unclear ? 'may not have been sent' : 'was not sent'}.`, `Error: ${why}`, unclear ? UNCLEAR : AGAIN],
};
const alertMail = (date, lines) => ({
  subject: `Koott daily report FAILED — ${date} (IST)`,
  text: lines.join('\n\n'),
  html: `<div style="font-family:Arial,sans-serif"><h2>Daily report failed</h2>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}</div>`,
});

/** Tells the alert address. A failure here is logged, never thrown: the run has failed already. */
async function alert(date, lines) {
  const to = env.DAILY_REPORT_ALERT_RECIPIENTS || [];
  if (!to.length) {
    logger.error({ event: 'daily-report.nobody-told', date }, 'The daily booking report failed and DAILY_REPORT_ALERT_RECIPIENTS is empty: only this log says so');
    return;
  }
  try {
    await require('../utils/emailService').sendCustomEmail({
      to,
      ...alertMail(date, lines),
      about: { kind: 'Daily booking report alert', id: date },
    });
  } catch (err) {
    logger.error({ event: 'daily-report.alert-not-sent', date, err }, 'The alert about the daily booking report was not sent');
  }
}

/** Changes the date's row while it is still ours; false when it is not. */
async function change(date, me, patch) {
  const { data, error } = await supabaseAdmin.from(TABLE).update(patch).eq('report_date', date).eq('claimed_by', me).select('report_date');
  if (error) throw error;
  return (data || []).length > 0;
}

/** Makes the date ours: { mine: true }, or why not. */
async function claim(date, me) {
  const now = new Date();
  const { error } = await supabaseAdmin.from(TABLE).insert([{ report_date: date, claimed_by: me, claimed_at: now.toISOString() }]);
  if (!error) return { mine: true };
  if (error.code !== '23505') throw error;
  const { data: row, error: readError } = await supabaseAdmin.from(TABLE).select('*').eq('report_date', date).maybeSingle();
  if (readError) throw readError;
  if (!row) return { why: 'in-progress' };
  if (row.sent_at) return { why: 'already-sent' };
  const old = (at) => now - Date.parse(at) > CLAIM_MS;
  if (row.sending_at) {
    // It stopped while the mail server had it. Told once: whoever sets failed_at tells.
    if (row.failed_at || !old(row.sending_at)) return { why: row.failed_at ? 'unclear' : 'in-progress' };
    return { why: 'unclear', tell: await change(date, row.claimed_by, { failed_at: now.toISOString() }) };
  }
  if (!row.failed_at && !old(row.claimed_at)) return { why: 'in-progress' };
  // Of two programs that see this, one still finds the old owner.
  const mine = await change(date, row.claimed_by, { claimed_by: me, claimed_at: now.toISOString(), failed_at: null });
  return mine ? { mine: true } : { why: 'in-progress' };
}

async function sendDailyBookingReport({ date = todayIst() } = {}) {
  if (!readers().length) {
    logger.info({ event: 'daily-report.no-recipients', date }, 'Daily booking report not sent: DAILY_REPORT_RECIPIENTS is empty');
    return { success: true, sent: false, reason: 'no-recipients' };
  }
  const me = randomUUID();
  let mine = false;
  let sending = false;
  try {
    const got = await claim(date, me);
    if (!got.mine) {
      if (got.tell) await alert(date, ALERTS.cutOff(date));
      return { success: !got.tell, sent: false, reason: got.why };
    }
    mine = true;
    const mail = toEmail(await gather(date));
    if (!(await change(date, me, { sending_at: new Date().toISOString() }))) return { success: true, sent: false, reason: 'in-progress' };
    sending = true;
    const answer = await require('../utils/emailService').sendCustomEmail({ ...mail, about: { kind: 'Daily booking report', id: date } });
    await change(date, me, { sent_at: new Date().toISOString() });
    const refused = (answer?.rejected || []).length;
    if (refused) await alert(date, ALERTS.refused(date, refused));
    return { success: true, sent: true, refused };
  } catch (err) {
    const unclear = sending && err?.notSent !== true;
    const why = redactText(String(err?.message || err)).slice(0, 300);
    logger.error({ event: 'daily-report.failed', date, unclear, err }, 'The daily booking report failed');
    if (mine) {
      await change(date, me, { failed_at: new Date().toISOString(), ...(unclear ? {} : { sending_at: null }) })
        .catch((e) => logger.error({ event: 'daily-report.not-noted', date, err: e }, 'The failure of the daily booking report could not be noted'));
    }
    await alert(date, ALERTS.failed(date, why, unclear));
    return { success: false, sent: false, reason: unclear ? 'unclear' : 'not-sent' };
  }
}

async function checkDailyBookingReport({ date = todayIst() } = {}) {
  if (!readers().length) return { success: true, sent: false, reason: 'no-recipients' };
  const { data: row, error } = await supabaseAdmin.from(TABLE).select('claimed_at, sending_at, sent_at, failed_at').eq('report_date', date).maybeSingle();
  if (error) throw error;
  if (row && (row.sent_at || row.failed_at || Date.now() - Date.parse(row.sending_at || row.claimed_at) <= CLAIM_MS)) return { success: true, sent: false, reason: 'nothing-to-do' };
  logger.warn({ event: 'daily-report.cut-off', date, begun: Boolean(row) }, 'The daily booking report was cut off or never begun; it is looked after now');
  return sendDailyBookingReport({ date });
}

module.exports = { sendDailyBookingReport, checkDailyBookingReport, gather, toExcel, toEmail, alertMail, ALERTS, ACTIVE };
