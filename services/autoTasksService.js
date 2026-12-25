/**
 * Automatic tasks — "Koott dashboards and tasks plan" → Automatic tasks.
 *
 * Every 15 minutes the system looks for the moments a person must act and creates one
 * task per moment (tasks.auto_key makes each one unique, so nothing is created twice):
 *
 *   new lead not contacted within 2 h          → Call this lead            Operations team
 *   session cancelled                           → Reschedule the client      Operations team
 *   package has 1 session left                  → Renewal call               Operations team
 *     (and was used or bought in the last 60 days)
 *   client missed a session (no-show)           → Check in with the client   Operations team (+ therapist told)
 *   no booking 30 days after a first session    → Follow-up call             Operations team
 *   payment failed / booking left unpaid        → Payment follow-up          Operations team (+ Finance told)
 *   session ended, not marked done              → Mark the session complete  the therapist
 *   therapist has no open slots for 2 weeks     → Update your availability   the therapist          (daily)
 *   therapist's Google Calendar needs reconnect → Reconnect your calendar    the therapist (+ HR)   (daily)
 *   therapist blocks time over booked sessions  → Reschedule the client      Operations team
 *   a licence / contract expires within 30 days → Renew the document     the person (+ HR)      (daily)
 *   blog post not updated for 6 months          → Review this post           Marketing team         (daily)
 *   an event is 3 days away                     → Send reminders, confirm    Marketing team (+ Ops) (daily)
 *   a client cancels a paid session             → Process the refund         Finance team
 *   a held session has no therapist's share     → Set the missing rate       Finance team          (daily; services/shareMissingTasks.js)
 *   the month ends                              → Run payouts; check receipts Finance team          (1st)
 *
 * Plus deadline reminders: a notification the day before and on the day.
 * Tasks carry only what is needed to act — never clinical details.
 */
const { supabaseAdmin } = require('../config/supabase');
const { teamByName, teamMembers, isMissingTable } = require('../utils/people');
const { bookedMinutes } = require('../utils/sessionMeetDuration');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');

const IST_OFFSET_MS = 330 * 60 * 1000;
const istNow = () => new Date(Date.now() + IST_OFFSET_MS);
const istDay = (d = new Date()) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const inHours = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
const clientRef = (id) => `K-${String(id || '').replace(/-/g, '').slice(0, 6).toUpperCase()}`;

let lastDaily = null;
let running = false;
/** What could not be read or written in this run: the rule goes on with the next one, the job says it failed. */
let failures = 0;
const missed = (what, e) => { failures += 1; console.warn(`autoTasks: ${what} failed:`, e.message); };

/** The rows of a read; a read that failed is an error, not "nothing to do". */
async function read(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

/** The new task, or null when it was there already or could not be written. */
async function make(fields) {
  const { createTask } = require('../controllers/tasksController');
  try {
    return await createTask(fields, { type: 'system' });
  } catch (e) {
    if (isMissingTable(e)) throw e;
    missed('a task', e);
    return null;
  }
}

/** Rows about clients, without those of a deleted client: there is nobody to call (story 5.8). */
async function withClient(rows) {
  const ids = [...new Set((rows || []).map((r) => r.client_id).filter(Boolean))];
  if (!ids.length) return rows || [];
  let gone;
  try {
    gone = new Set((await fetchAllByIds(ids, (part) => supabaseAdmin.from('clients').select('id').in('id', part).not('erased_at', 'is', null).order('id'))).map((c) => c.id));
  } catch (e) {
    if (e.code === '42703') return rows; // a database before 0080
    throw e; // not known who is deleted: nobody is told to call them
  }
  return rows.filter((r) => !gone.has(r.client_id));
}

const warnedMissing = new Set();
async function safe(name, fn) {
  try {
    return await fn();
  } catch (e) {
    // A rule whose table is not there yet (e.g. SQL 0022 not run) is skipped on its own;
    // it must never stop the other rules.
    if (isMissingTable(e)) {
      if (!warnedMissing.has(name)) { console.warn(`autoTasks: ${name} off until its SQL migration is run.`); warnedMissing.add(name); }
      return 0;
    }
    missed(name, e);
    return 0;
  }
}

/* --------------------------------------------------------------- the rules */

async function uncontactedLeads(ops) {
  const data = await read(supabaseAdmin.from('leads').select('id, name, source, source_detail, created_at')
    .eq('stage', 'new').is('contacted_at', null)
    .lt('created_at', new Date(Date.now() - 2 * 3600 * 1000).toISOString())
    .gt('created_at', new Date(Date.now() - 3 * 864e5).toISOString()) // not the backfilled history
    .limit(100));
  let n = 0;
  for (const l of data || []) {
    const t = await make({
      title: `Call this lead: ${l.name || 'New lead'} (${l.source}${l.source_detail ? ` · ${l.source_detail}` : ''})`,
      assignee_type: 'team', assignee_id: ops.id, priority: 'urgent', deadline: inHours(1), deadline_has_time: true,
      link_type: 'lead', link_id: l.id, link_label: l.name || 'Lead', auto_key: `lead_call:${l.id}`,
    });
    if (t) n += 1;
  }
  return n;
}

async function cancelledSessions(ops) {
  const today = istDay();
  // 'cancelled' (admin) and 'canceled' (the client cancelled from their dashboard)
  const data = await read(supabaseAdmin.from('sessions').select('id, client_id, scheduled_date, scheduled_time')
    .in('status', ['cancelled', 'canceled']).gte('updated_at', new Date(Date.now() - 2 * 864e5).toISOString()).gte('scheduled_date', today).limit(100));
  let n = 0;
  for (const s of await withClient(data)) {
    if (await make({
      title: `Reschedule the client ${clientRef(s.client_id)} — session on ${s.scheduled_date} was cancelled`,
      assignee_type: 'team', assignee_id: ops.id, priority: 'high', deadline: inHours(24),
      link_type: 'session', link_id: s.id, link_label: `Session ${s.scheduled_date} ${String(s.scheduled_time || '').slice(0, 5)}`,
      auto_key: `reschedule:${s.id}`,
    })) n += 1;
  }
  return n;
}

/** A package that ended long ago needs no call: without a limit, the first night after the switch would ask for one for every old package. */
const RENEWAL_DAYS = 60;
async function renewals(ops) {
  const since = addDays(istDay(), -RENEWAL_DAYS);
  const packages = (await fetchAll(() => supabaseAdmin.from('client_packages').select('id, client_id, package_id, remaining_sessions, status, created_at')
    .eq('remaining_sessions', 1).order('id'))).filter((x) => !x.status || x.status === 'active');
  const sessions = await fetchAllByIds([...new Set(packages.map((p) => p.client_id).filter(Boolean))], (part) => supabaseAdmin.from('sessions')
    .select('id, client_id, package_id, package_group_id, status, scheduled_date').in('client_id', part).gte('scheduled_date', since).order('id'));
  // A purchase's sessions carry its id as their group. Older ones know only which package was bought.
  const used = (p) => sessions.some((s) => s.client_id === p.client_id && !['cancelled', 'canceled'].includes(s.status)
    && (s.package_group_id === p.id || (p.package_id && s.package_id === p.package_id)));
  let n = 0;
  for (const p of await withClient(packages.filter((x) => used(x) || istDay(new Date(x.created_at)) >= since))) {
    if (await make({
      title: `Renewal call: client ${clientRef(p.client_id)} has 1 session left`,
      assignee_type: 'team', assignee_id: ops.id, priority: 'normal', deadline: inHours(72),
      link_type: 'client', link_id: p.client_id, link_label: `Client ${clientRef(p.client_id)}`, auto_key: `renewal:${p.id}`,
    })) n += 1;
  }
  return n;
}

async function missedSessions(ops) {
  const data = await read(supabaseAdmin.from('sessions').select('id, client_id, psychologist_id, scheduled_date')
    .eq('status', 'no_show').gte('updated_at', new Date(Date.now() - 2 * 864e5).toISOString()).limit(100));
  let n = 0;
  const { notify } = require('../controllers/tasksController');
  for (const s of await withClient(data)) {
    const t = await make({
      title: `Check in with client ${clientRef(s.client_id)} — missed the session on ${s.scheduled_date}`,
      assignee_type: 'team', assignee_id: ops.id, priority: 'high', deadline: inHours(24),
      link_type: 'session', link_id: s.id, link_label: `Session ${s.scheduled_date}`, auto_key: `noshow:${s.id}`,
    });
    if (t) {
      n += 1;
      if (s.psychologist_id) await notify([{ type: 'psychologist', id: s.psychologist_id }], t, 'status', 'Operations will check in with your client who missed a session.', { type: 'system' });
    }
  }
  return n;
}

async function quietClients(ops) {
  const day = addDays(istDay(), -30);
  const done = await read(supabaseAdmin.from('sessions').select('client_id').eq('status', 'completed').eq('scheduled_date', day).limit(200));
  const ids = [...new Set((await withClient(done)).map((s) => s.client_id).filter(Boolean))];
  // Which of these clients have any session after that day: one read for all of them
  // (was a count per client; "any row" is the same test as count > 0).
  const bookedSince = new Set();
  for (let i = 0; i < ids.length; i += 100) {
    const rows = await fetchAll(() => supabaseAdmin.from('sessions').select('id, client_id')
      .in('client_id', ids.slice(i, i + 100)).gt('scheduled_date', day)
      .order('id'));
    rows.forEach((r) => bookedSince.add(r.client_id));
  }
  let n = 0;
  for (const clientId of ids) {
    if (bookedSince.has(clientId)) continue;
    if (await make({
      title: `Follow-up call: client ${clientRef(clientId)} hasn't booked for 30 days`,
      assignee_type: 'team', assignee_id: ops.id, priority: 'normal', deadline: inHours(72),
      link_type: 'client', link_id: clientId, link_label: `Client ${clientRef(clientId)}`, auto_key: `followup30:${clientId}:${day}`,
    })) n += 1;
  }
  return n;
}

async function failedPayments(ops) {
  const data = await read(supabaseAdmin.from('payments').select('id, client_id, amount, created_at')
    .eq('status', 'failed').not('razorpay_order_id', 'is', null)
    .gte('created_at', new Date(Date.now() - 2 * 864e5).toISOString()).limit(100));
  let n = 0;
  const { notify } = require('../controllers/tasksController');
  const finance = await teamByName('Finance');
  // One task per client per day, however many times they retried checkout — and none
  // when they paid successfully afterwards.
  const latest = new Map();
  (await withClient(data)).forEach((p) => {
    if (!p.client_id) return;
    const prev = latest.get(p.client_id);
    if (!prev || new Date(p.created_at) > new Date(prev.created_at)) latest.set(p.client_id, p);
  });
  for (const p of latest.values()) {
    const { count: paidAfter, error } = await supabaseAdmin.from('payments').select('id', { count: 'exact', head: true })
      .eq('client_id', p.client_id).eq('status', 'success').gt('created_at', p.created_at);
    if (error) missed('a look for a later payment', error);
    if (error || paidAfter) continue;
    const t = await make({
      title: `Payment follow-up: client ${clientRef(p.client_id)} — ₹${Number(p.amount || 0).toLocaleString('en-IN')} not paid`,
      assignee_type: 'team', assignee_id: ops.id, priority: 'high', deadline: inHours(24),
      link_type: 'client', link_id: p.client_id, link_label: `Client ${clientRef(p.client_id)}`,
      auto_key: `payfail:${p.client_id}:${istDay(new Date(p.created_at))}`,
    });
    if (t) {
      n += 1;
      await notify(await teamMembers(finance.id), t, 'status', 'FYI: Operations is following up an unpaid booking.', { type: 'system' });
    }
  }
  return n;
}

async function sessionsNotCompleted() {
  const today = istDay();
  const data = await read(supabaseAdmin.from('sessions').select('id, psychologist_id, client_id, scheduled_date, scheduled_time, status')
    .in('status', ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming'])
    .gte('scheduled_date', addDays(today, -3)).lte('scheduled_date', today).limit(300));
  const cutoff = Date.now() - 2 * 3600 * 1000; // 2 h after the start
  let n = 0;
  for (const s of data || []) {
    if (!s.psychologist_id || !s.scheduled_time) continue;
    const start = new Date(`${s.scheduled_date}T${String(s.scheduled_time).slice(0, 8)}+05:30`).getTime();
    if (start > cutoff) continue;
    if (await make({
      title: `Mark the session complete: ${s.scheduled_date} ${String(s.scheduled_time).slice(0, 5)} with client ${clientRef(s.client_id)}`,
      assignee_type: 'psychologist', assignee_id: s.psychologist_id, priority: 'normal', deadline: inHours(24),
      link_type: 'session', link_id: s.id, link_label: `Session ${s.scheduled_date}`, auto_key: `complete:${s.id}`,
    })) n += 1;
  }
  return n;
}

async function therapistAvailability() {
  const { getBookableSlotsMany } = require('../utils/sessionSlots');
  const data = await read(supabaseAdmin.from('psychologists').select('id, designation, is_active').neq('is_active', false));
  const from = istDay();
  const to = addDays(from, 14);
  const week = `${istNow().getUTCFullYear()}-w${Math.ceil(((istNow() - new Date(Date.UTC(istNow().getUTCFullYear(), 0, 1))) / 864e5 + 1) / 7)}`;
  // Every therapist's slots from one read per table (same calculation as getBookableSlots);
  // a therapist whose slots can't be worked out is skipped, as before.
  const list = data || [];
  const kindById = new Map(list.map((p) => [p.id, /psychiatr/i.test(p.designation || '') ? 'psychiatry_15' : 'individual']));
  const slotsById = await getBookableSlotsMany(list.map((p) => p.id), from, to, kindById);
  let n = 0;
  for (const p of list) {
    const got = slotsById.get(p.id);
    if (got instanceof Error) missed('the open hours of a therapist', got);
    const days = got instanceof Error ? null : (got || null);
    if (!days || days.some((d) => d.slots.length)) continue;
    if (await make({
      title: 'Update your availability — no open slots for the next 2 weeks',
      assignee_type: 'psychologist', assignee_id: p.id, priority: 'high', deadline: inHours(48),
      link_type: 'url', link_url: '/psychologist/availability', link_label: 'Your availability', auto_key: `availability:${p.id}:${week}`,
    })) n += 1;
  }
  return n;
}

async function calendarReconnect() {
  const data = await read(supabaseAdmin.from('psychologists').select('id, google_calendar_credentials, is_active').neq('is_active', false));
  const { notify } = require('../controllers/tasksController');
  const hr = await teamByName('HR');
  let n = 0;
  for (const p of data || []) {
    const c = p.google_calendar_credentials;
    if (!c || typeof c !== 'object' || c.refresh_token || !c.access_token) continue; // connected, or never connected
    const t = await make({
      title: 'Reconnect your Google Calendar — the sync has stopped',
      assignee_type: 'psychologist', assignee_id: p.id, priority: 'high', deadline: inHours(48),
      link_type: 'url', link_url: '/psychologist/settings', link_label: 'Calendar settings', auto_key: `calendar:${p.id}:${istDay()}`,
    });
    if (t) { n += 1; await notify(await teamMembers(hr.id), t, 'status', 'FYI: a therapist\'s calendar sync has stopped.', { type: 'system' }); }
  }
  return n;
}

async function staleBlogPosts(mkt) {
  const data = await read(supabaseAdmin.from('blogs').select('id, title, updated_at')
    .eq('status', 'published').lt('updated_at', new Date(Date.now() - 182 * 864e5).toISOString()).limit(20));
  let n = 0;
  for (const b of data || []) {
    if (await make({
      title: `Review this post: "${b.title}" (not updated for 6 months)`,
      assignee_type: 'team', assignee_id: mkt.id, priority: 'low', deadline: inHours(24 * 14),
      link_type: 'blog', link_id: b.id, link_label: b.title, auto_key: `blogreview:${b.id}:${String(b.updated_at).slice(0, 10)}`,
    })) n += 1;
  }
  return n;
}

async function monthEnd(finance) {
  const now = istNow();
  if (now.getUTCDate() !== 1) return 0;
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const label = prev.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const t = await make({
    title: `Run ${label} therapist payouts; check receipts`, assignee_type: 'team', assignee_id: finance.id, priority: 'high',
    deadline: inHours(24 * 9), template_key: 'monthly_payouts',
    checklist: require('../controllers/tasksController').TEMPLATES.monthly_payouts.steps.map((text, i) => ({ id: `s${i}`, text, done: false })),
    link_type: 'url', link_url: '/finance/payouts', link_label: 'Payouts', auto_key: `payouts:${prev.toISOString().slice(0, 7)}`,
  });
  return t ? 1 : 0;
}

/** A client cancelled a paid session → Process the refund (Finance). Admin's "cancel & refund" refunds itself. */
async function refundRequests(finance) {
  const data = await read(supabaseAdmin.from('sessions').select('*')
    .eq('status', 'canceled').gte('updated_at', new Date(Date.now() - 3 * 864e5).toISOString()).order('updated_at', { ascending: false }).limit(100));
  let n = 0;
  // Refunds are Operations' refund requests now (header icon → Refund → Razorpay). This
  // rule is the safety net: a cancelled paid session without a request gets one.
  const { createRefundRequest } = require('../utils/refunds');
  const existing = await read(supabaseAdmin.from('refund_requests').select('session_id')
    .in('session_id', (data || []).map((s) => s.id).concat(['00000000-0000-0000-0000-000000000000'])));
  const has = new Set((existing || []).map((r) => r.session_id));
  for (const s of data || []) {
    // Sessions 2 and on of a package have no payment or price of their own: their group has (story 5.8).
    const paid = s.payment_id || Number(s.price) > 0 || Number(s.amount) > 0 || s.package_group_id;
    // package_cancel_rule: this one was already decided when it was cancelled (request or give_back).
    if (!paid || has.has(s.id) || s.package_cancel_rule) continue;
    try {
      if (await createRefundRequest({ sessionId: s.id, source: 'system', reason: 'Cancelled by the client (found automatically)', orThrow: true })) n += 1;
    } catch (e) {
      if (isMissingTable(e)) throw e;
      missed('a refund request', e);
    }
  }
  return n;
}

/** Therapist blocks out time that already has booked sessions → reschedule them (Operations). */
async function unavailableOverBookings(ops) {
  const today = istDay();
  const blocks = await read(supabaseAdmin.from('psychologist_date_blocks')
    .select('id, psychologist_id, date, block_entire_day, time_slots, updated_at')
    .gte('date', today).gte('updated_at', new Date(Date.now() - 3 * 864e5).toISOString()).limit(200));
  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  // The booked sessions on every blocked day: one read for all the blocks, a page at a time
  // (was one read per block, story 13.4c, CH-18), then matched to each block by therapist and
  // date.
  const list = blocks || [];
  const onDay = new Map();
  const dayKey = (p, d) => `${p}|${String(d).slice(0, 10)}`;
  const psychIds = [...new Set(list.map((b) => b.psychologist_id).filter(Boolean))];
  const days = [...new Set(list.map((b) => b.date).filter(Boolean))];
  if (psychIds.length && days.length) {
    const rows = await fetchAll(() => supabaseAdmin.from('sessions')
      .select('id, psychologist_id, client_id, scheduled_date, scheduled_time, session_type, duration_minutes, package:packages(package_type)')
      .in('psychologist_id', psychIds).in('scheduled_date', days)
      .in('status', ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming'])
      .order('id'));
    rows.forEach((r) => {
      const k = dayKey(r.psychologist_id, r.scheduled_date);
      if (!onDay.has(k)) onDay.set(k, []);
      onDay.get(k).push(r);
    });
  }
  let n = 0;
  for (const b of list) {
    const sessions = onDay.get(dayKey(b.psychologist_id, b.date)) || [];
    const hours = (b.time_slots || []).map(toMin).filter((x) => x !== null);
    for (const s of sessions || []) {
      const start = toMin(s.scheduled_time);
      const len = bookedMinutes({ packageType: s.package?.package_type, sessionType: s.session_type, durationMinutes: s.duration_minutes });
      const hit = b.block_entire_day || hours.some((h) => start !== null && start < h + 60 && h < start + len);
      if (!hit) continue;
      if (await make({
        title: `Reschedule client ${clientRef(s.client_id)} — the therapist is now unavailable on ${s.scheduled_date} at ${String(s.scheduled_time).slice(0, 5)}`,
        assignee_type: 'team', assignee_id: ops.id, priority: 'urgent', deadline: inHours(12),
        link_type: 'session', link_id: s.id, link_label: `Session ${s.scheduled_date} ${String(s.scheduled_time).slice(0, 5)}`,
        auto_key: `unavailable:${s.id}:${b.date}`,
      })) n += 1;
    }
  }
  return n;
}

/** An event is 3 days away → send reminders, confirm the link or venue (Marketing; Operations told). */
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function eventDayOf(page) {
  const text = JSON.stringify(page.cms_data || page.content || {});
  const sched = /"schedule"\s*:\s*"([^"]+)"/.exec(text)?.[1] || /"date"\s*:\s*"([^"]+)"/.exec(text)?.[1] || '';
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*,?\s+(\d{4})/.exec(sched);
  if (!m || MONTHS[m[2].toLowerCase()] === undefined) return null;
  return new Date(Date.UTC(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]))).toISOString().slice(0, 10);
}
async function eventsSoon(mkt, ops) {
  const data = await read(supabaseAdmin.from('event_pages').select('slug, title, is_published, cms_data, content').eq('is_published', true).limit(200));
  const today = istDay();
  const { notify } = require('../controllers/tasksController');
  let n = 0;
  for (const p of data || []) {
    const day = eventDayOf(p);
    if (!day || day < today || day > addDays(today, 3)) continue;
    const t = await make({
      title: `Event on ${day}: send reminders and confirm the meeting link or venue — ${p.title || p.slug}`,
      assignee_type: 'team', assignee_id: mkt.id, priority: 'high', deadline: new Date(`${addDays(day, -1)}T18:00:00+05:30`).toISOString(),
      link_type: 'url', link_url: `/events/${p.slug}`, link_label: p.title || p.slug, auto_key: `event3:${p.slug}:${day}`,
    });
    if (t) { n += 1; await notify(await teamMembers(ops.id), t, 'status', 'FYI: an event is 3 days away.', { type: 'system' }); }
  }
  return n;
}

/** A licence / contract expires within 30 days → Renew the document (HR team + the person). */
async function expiringDocuments(hr) {
  const today = istDay();
  const { data, error } = await supabaseAdmin.from('staff_documents').select('id, person_type, person_id, title, kind, expires_on')
    .not('expires_on', 'is', null).lte('expires_on', addDays(today, 30)).gte('expires_on', addDays(today, -60)).limit(200);
  if (error) throw error;
  const { notify } = require('../controllers/tasksController');
  let n = 0;
  for (const d of data || []) {
    const t = await make({
      title: `Renew the ${d.kind === 'id_proof' ? 'ID' : d.kind}: "${d.title}" ${d.expires_on < today ? 'expired' : 'expires'} on ${d.expires_on}`,
      assignee_type: d.person_type, assignee_id: d.person_id, priority: d.expires_on < today ? 'urgent' : 'high',
      deadline: new Date(`${d.expires_on}T12:00:00+05:30`).toISOString(),
      details: 'Upload the renewed document in Documents (HR keeps a copy).',
      link_type: 'person', link_id: `${d.person_type}:${d.person_id}`, link_label: d.title, auto_key: `docexpiry:${d.id}:${d.expires_on}`,
    });
    if (t) { n += 1; await notify(await teamMembers(hr.id), t, 'status', 'FYI: a document is about to expire.', { type: 'system' }); }
  }
  return n;
}

/** Deadline reminders: the day before and on the day (once each). */
async function reminders() {
  const today = istDay();
  const tomorrow = addDays(today, 1);
  const data = await read(supabaseAdmin.from('tasks').select('*').not('status', 'in', '(done,cancelled)')
    .gte('deadline', new Date(`${today}T00:00:00+05:30`).toISOString())
    .lt('deadline', new Date(`${addDays(today, 2)}T00:00:00+05:30`).toISOString()).limit(500));
  const { notifyMany } = require('../controllers/tasksController');
  // Members of every team involved, in one query (was one query per task: N+1).
  const teamIds = [...new Set((data || []).filter((t) => t.assignee_type === 'team' && !t.claimed_by_id).map((t) => t.assignee_id))];
  const membersOf = new Map(teamIds.map((id) => [id, []]));
  if (teamIds.length) {
    const { data: rows, error } = await supabaseAdmin.from('team_members').select('team_id, person_type, person_id').in('team_id', teamIds);
    if (error) throw error;
    (rows || []).forEach((m) => membersOf.get(m.team_id)?.push({ type: m.person_type, id: m.person_id }));
  }
  const entries = [];
  for (const t of data || []) {
    const due = istDay(new Date(t.deadline));
    const kind = due === today ? 'due_today' : due === tomorrow ? 'due_tomorrow' : null;
    if (!kind) continue;
    const people = t.claimed_by_id
      ? [{ type: t.claimed_by_type, id: t.claimed_by_id }]
      : t.assignee_type === 'team' ? (membersOf.get(t.assignee_id) || []) : [{ type: t.assignee_type, id: t.assignee_id }];
    entries.push({ people, task: t, kind, message: kind === 'due_today' ? 'A task is due today.' : 'A task is due tomorrow.', dedupeKey: `${kind}:${t.id}` });
  }
  // One batched write for all of them; returns how many reminders were new this run.
  return notifyMany(entries);
}

/**
 * A lead who booked becomes a client: sessions booked by ANY route (website, manual,
 * package, credit) in the window convert the client's open leads matched by phone or email.
 * (Paid website bookings also do this at once — utils/bookingAccounts.markLeadBooked.)
 */
async function leadsThatBooked(hours) {
  const { data, error } = await supabaseAdmin.from('sessions').select('client_id')
    .gte('created_at', new Date(Date.now() - hours * 3600e3).toISOString())
    .not('status', 'in', '(cancelled,canceled,refunded)').not('client_id', 'is', null).limit(500);
  if (error) throw error;
  // Reads every client's open leads at once, then converts client by client in this order
  // (utils/leads convertLeadsForClients: same result as converting one at a time).
  const { convertLeadsForClients } = require('../utils/leads');
  return convertLeadsForClients([...new Set((data || []).map((s) => s.client_id))], { reason: 'Booked a session' });
}

/* ------------------------------------------------------------------ runner */

/** The counts per rule; with { success: false, reason } when something could not be read or written. */
async function runAutoTasks({ daily = null } = {}) {
  if (running) return null;
  running = true;
  failures = 0;
  const out = {};
  try {
    const [ops, finance, mkt] = await Promise.all([teamByName('Operations'), teamByName('Finance'), teamByName('Marketing')]);
    // The task-creating rules read different things and each dedupes on its own auto_key,
    // so they run together. Deadline reminders and "leads that booked" still run after them
    // (reminders must see the tasks this run created, as before), and the daily rules after
    // those, in the same order of stages as before. Each rule's own steps are unchanged.
    const together = async (rules) => {
      const counts = await Promise.all(rules.map(([, name, fn]) => safe(name, fn)));
      rules.forEach(([key], i) => { out[key] = counts[i]; });
    };
    await together([
      ['leads', 'leads', () => uncontactedLeads(ops)],
      ['cancelled', 'cancelled', () => cancelledSessions(ops)],
      ['renewals', 'renewals', () => renewals(ops)],
      ['missed', 'missed', () => missedSessions(ops)],
      ['payments', 'payments', () => failedPayments(ops)],
      ['complete', 'complete', () => sessionsNotCompleted()],
      ['unavailable', 'unavailable', () => unavailableOverBookings(ops)],
      ['refunds', 'refunds', () => refundRequests(finance)],
    ]);
    out.reminders = await safe('reminders', () => reminders());
    out.leadsBooked = await safe('leads that booked', () => leadsThatBooked(1));
    const today = istDay();
    const runDaily = daily === true || (daily === null && lastDaily !== today && istNow().getUTCHours() >= 9);
    if (runDaily) {
      const before = failures;
      await together([
        ['quiet', 'quiet clients', () => quietClients(ops)],
        ['availability', 'availability', () => therapistAvailability()],
        ['calendar', 'calendar', () => calendarReconnect()],
        ['blog', 'blog', () => staleBlogPosts(mkt)],
        ['events', 'events', () => eventsSoon(mkt, ops)],
        ['documents', 'documents', async () => expiringDocuments(await teamByName('HR'))],
        ['monthEnd', 'month end', () => monthEnd(finance)],
        ['noShare', 'sessions without a share', () => require('./shareMissingTasks').run(finance)],
      ]);
      out.leadsBookedDaily = await safe('leads that booked (3 days)', () => leadsThatBooked(72));
      // One that failed is tried again in 15 minutes, not tomorrow: "30 days ago" is another day then.
      if (failures === before) lastDaily = today;
    }
    const made = Object.values(out).reduce((a, b) => a + (Number(b) || 0), 0);
    if (made) console.log('🗂️  Automatic tasks:', out);
    return failures ? { ...out, success: false, reason: `${failures} read(s) or write(s) failed` } : out;
  } catch (e) {
    if (isMissingTable(e)) {
      if (!runAutoTasks.warned) { console.warn('🗂️  Automatic tasks are off until migration 0021 is run (backend/supabase/RUN_PENDING_0021.sql).'); runAutoTasks.warned = true; }
      return null;
    }
    console.warn('autoTasks: run failed:', e.message);
    return { success: false, reason: 'the teams could not be read' };
  } finally {
    running = false;
  }
}

// Scheduled as `auto-tasks` in jobs/registry.js (every 15 minutes, `node worker.js`; story
// 13.4b). AUTO_TASKS=off keeps it off.
module.exports = { runAutoTasks, eventDayOf, monthEnd, refundRequests, leadsThatBooked, isRunning: () => running };
