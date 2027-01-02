/**
 * The admin shell (admin redesign Phase 1): the sidebar badges, the bell inbox and the
 * ⌘K search. Admin and superadmin only (routes/admin.js mounts these behind requireAdmin).
 *
 *   GET  /api/admin/nav-counts   { tasksOpen, inboxUnread, rescheduleRequests, leadsToCall, sessionsToMark }   (S1.4)
 *   GET  /api/admin/inbox        { items: [{ key, type, title, subtitle, createdAt, href, seen }] }              (S1.5)
 *   POST /api/admin/inbox/seen   { keys: [...] } | { all: true }  → { marked }                                  (S1.5)
 *   GET  /api/admin/search?q=    { clients, bookings, leads, therapists }                                      (S1.6)
 *
 * Every answer is wrapped like the rest of the staff API: { success: true, data }.
 * Nav counts are polled every 60 s by each open admin tab, so they are head-only
 * count queries run in parallel. Nothing here logs names, phones or emails.
 */

const { supabaseAdmin } = require('../config/supabase');
const { personOf } = require('../utils/staffRoles');
const { teamIdsOf, isMissingTable } = require('../utils/people');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const { getClientDisplayName, getPsychologistDisplayName } = require('../utils/sessionTitleFormatter');

const ok = (res, data) => res.status(200).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');

/* ------------------------------------------------------------------ time */

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
/** The inbox shows the last 30 days, newest first, at most 50 items; and beside them every open price, however old. */
const INBOX_DAYS = 30;
const INBOX_MAX = 50;
/** A session needs marking 2 h after it started (as services/autoTasksService.js). */
const MARK_AFTER_MS = 2 * 3600 * 1000;
/** ...and only for the last 30 days: older unmarked rows are history, not today's work. */
const MARK_WINDOW_DAYS = 30;

/** { day: 'YYYY-MM-DD', time: 'HH:MM:SS' } of an instant, in IST (sessions are stored in IST). */
const istParts = (ms) => {
  const iso = new Date(ms + IST_OFFSET_MS).toISOString();
  return { day: iso.slice(0, 10), time: iso.slice(11, 19) };
};

/** Session statuses that are booked but not yet completed / no-show / cancelled. */
const UNMARKED = ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming'];
/** Refund requests that still need someone (controllers/refundsController.js ATTENTION). */
const REFUND_ATTENTION = ['pending', 'failed'];
/** Safety alerts not yet closed. */
const SAFETY_OPEN = ['open', 'acknowledged'];

/* --------------------------------------------------------------- queries */

/**
 * Open tasks for the caller: the Tasks page "mine" view (tasksController.listTasks) —
 * assigned to me, claimed by me, or assigned to one of my teams — not done / archived.
 */
async function openTasksQuery(user) {
  const me = personOf(user);
  const teams = await teamIdsOf(me);
  const parts = [
    `and(assignee_type.eq.${me.type},assignee_id.eq.${me.id})`,
    `and(claimed_by_type.eq.${me.type},claimed_by_id.eq.${me.id})`,
  ];
  if (teams.length) parts.push(`and(assignee_type.eq.team,assignee_id.in.(${teams.join(',')}))`);
  return supabaseAdmin.from('tasks').select('id', { count: 'exact', head: true })
    .or(parts.join(','))
    .not('status', 'in', '(done,cancelled)');
}

/**
 * Pending reschedule requests addressed to the caller. A client's request inside 24 h
 * writes one 'warning' notification per admin, titled "Reschedule Request (Within 24
 * Hours)" (clientController); approving or rejecting marks it read. The admin's own copy
 * is counted, so N admins do not see N copies.
 */
const rescheduleBase = (sel, opts) => (userId) => supabaseAdmin.from('notifications').select(sel, opts)
  .eq('user_id', userId)
  .eq('related_type', 'session')
  .eq('type', 'warning')
  .eq('is_read', false)
  .ilike('title', 'Reschedule Request%');

/** Leads to call: new ones, plus contacted / follow-up leads whose follow-up date has come. */
const leadsToCallFilter = (nowIso) => `stage.eq.new,and(stage.in.(contacted,follow_up),next_follow_up_at.lte."${nowIso}")`;

/** Sessions that started 2 h+ ago (in the last 30 days) and are still not completed / no-show. */
function sessionsToMarkQuery(now) {
  const cutoff = istParts(now - MARK_AFTER_MS);
  const from = istParts(now - MARK_WINDOW_DAYS * DAY_MS).day;
  return supabaseAdmin.from('sessions').select('id', { count: 'exact', head: true })
    .in('status', UNMARKED)
    .gte('scheduled_date', from)
    .or(`scheduled_date.lt.${cutoff.day},and(scheduled_date.eq.${cutoff.day},scheduled_time.lte.${cutoff.time})`);
}

async function countOf(promise) {
  const { count, error } = await promise;
  if (error) throw error;
  return count || 0;
}

/* ----------------------------------------------------------------- inbox */

const shortRef = (id) => String(id || '').slice(0, 8);
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const sourceLabel = (s) => String(s || 'manual').replace(/_/g, ' ');

/**
 * The inbox items, newest first, without read state. `detail` = false fetches only what
 * the keys and order need (nav-counts' unread badge); true also shapes title / subtitle.
 */
async function inboxItems(userId, { detail = true, now = Date.now() } = {}) {
  const since = new Date(now - INBOX_DAYS * DAY_MS).toISOString();
  const [safety, refunds, reschedules, leads, prices, profiles] = await Promise.all([
    supabaseAdmin.from('safety_alerts')
      .select(detail ? 'id, client_ref, status, created_at' : 'id, created_at')
      .in('status', SAFETY_OPEN).gte('created_at', since)
      .order('created_at', { ascending: false }).limit(INBOX_MAX),
    supabaseAdmin.from('refund_requests')
      .select(detail ? 'id, session_id, amount_suggested, source, status, created_at' : 'id, created_at')
      .in('status', REFUND_ATTENTION).gte('created_at', since)
      .order('created_at', { ascending: false }).limit(INBOX_MAX),
    rescheduleBase(detail ? 'id, related_id, created_at' : 'id, created_at')(userId)
      .gte('created_at', since)
      .order('created_at', { ascending: false }).limit(INBOX_MAX),
    supabaseAdmin.from('leads')
      .select(detail ? 'id, name, source, source_detail, created_at' : 'id, created_at')
      .eq('stage', 'new').gte('created_at', since)
      .order('created_at', { ascending: false }).limit(INBOX_MAX),
    // HR's, until Admin decides (story 5.3): nothing else reminds Admin of one, so neither age nor number hides it.
    fetchAll(() => supabaseAdmin.from('price_suggestions')
      .select(detail ? 'id, psychologist_id, suggested_at' : 'id, suggested_at')
      .eq('status', 'open').order('id')).then((data) => ({ data }), (error) => ({ error })),
    // What therapists want changed in their profile, one item each (0098).
    fetchAll(() => supabaseAdmin.from('profile_changes').select('id, psychologist_id, suggested_at')
      .eq('status', 'open').order('id')).then((data) => ({ data }), (error) => ({ error })),
  ]);
  // A source that fails (or a table not created yet) leaves the others standing.
  const rows = (r, what) => {
    if (r.error && ['price suggestions', 'profile changes'].includes(what) && isMissingTable(r.error)) return []; // before 0096, 0098
    if (r.error) { console.warn(`[adminShell] inbox: ${what} unavailable:`, r.error.code || r.error.message); return []; }
    return r.data || [];
  };

  let sessionsById = {};
  const rescheduleRows = rows(reschedules, 'reschedule requests');
  if (detail) {
    const ids = [...new Set(rescheduleRows.map((n) => n.related_id).filter(Boolean))];
    if (ids.length) {
      const { data } = await supabaseAdmin.from('sessions').select('id, scheduled_date, scheduled_time').in('id', ids);
      sessionsById = Object.fromEntries((data || []).map((s) => [s.id, s]));
    }
  }
  const priceRows = rows(prices, 'price suggestions');
  // One item for each therapist: their newest change, so that another one rings again.
  const profileRows = [...rows(profiles, 'profile changes').sort((a, b) => String(a.suggested_at).localeCompare(String(b.suggested_at)))
    .reduce((newest, c) => newest.set(c.psychologist_id, c), new Map()).values()];
  let therapistsById = {};
  if (detail && (priceRows.length || profileRows.length)) {
    const data = await fetchAllByIds([...new Set([...priceRows, ...profileRows].map((p) => p.psychologist_id))], (part) => supabaseAdmin.from('psychologists').select('id, first_name, last_name').in('id', part).order('id')).catch(() => []);
    therapistsById = Object.fromEntries(data.map((t) => [t.id, `${t.first_name || ''} ${t.last_name || ''}`.trim()]));
  }

  const items = [
    ...rows(safety, 'safety alerts').map((a) => ({
      key: `safety:${a.id}`, type: 'safety', createdAt: a.created_at, href: `/admin/safety?open=${a.id}`,
      ...(detail && {
        title: `Urgent safety alert${a.client_ref ? ` · ${a.client_ref}` : ''}`,
        subtitle: a.status === 'acknowledged' ? 'Acknowledged, not closed' : 'Open — needs the clinical lead',
      }),
    })),
    ...rows(refunds, 'refund requests').map((r) => ({
      key: `refund:${r.id}`, type: 'refund', createdAt: r.created_at, href: `/admin/bookings?refund=${r.id}`,
      ...(detail && {
        title: `Refund request · ${money(r.amount_suggested)}`,
        subtitle: `${r.status === 'failed' ? 'Refund failed' : 'Pending'} · requested by ${r.source || 'staff'}`,
      }),
    })),
    ...rescheduleRows.map((n) => {
      const s = sessionsById[n.related_id];
      return {
        key: `reschedule:${n.id}`, type: 'reschedule', createdAt: n.created_at, href: `/admin/rescheduling?open=${n.id}`,
        ...(detail && {
          title: 'Reschedule request (within 24 hours)',
          subtitle: s ? `Session on ${s.scheduled_date} at ${String(s.scheduled_time || '').slice(0, 5)}` : `Session ${shortRef(n.related_id)}`,
        }),
      };
    }),
    ...rows(leads, 'leads').map((l) => ({
      key: `lead:${l.id}`, type: 'lead', createdAt: l.created_at, href: `/admin/leads?open=${l.id}`,
      ...(detail && {
        title: `New lead${l.name ? ` · ${l.name}` : ''}`,
        subtitle: `From ${sourceLabel(l.source)}${l.source_detail ? ` · ${l.source_detail}` : ''}`,
      }),
    })),
  ];
  const openPrices = priceRows.map((p) => ({
    key: `price:${p.id}`, type: 'price', createdAt: p.suggested_at, href: '/admin/price-suggestions',
    ...(detail && {
      title: `Price to approve${therapistsById[p.psychologist_id] ? ` · ${therapistsById[p.psychologist_id]}` : ''}`,
      subtitle: 'Suggested by staff. Clients pay the old price until you approve it.',
    }),
  }));
  const openProfiles = profileRows.map((p) => ({
    key: `profile:${p.id}`, type: 'profile', createdAt: p.suggested_at, href: '/admin/profile-changes',
    ...(detail && {
      title: `Profile change to approve${therapistsById[p.psychologist_id] ? ` · ${therapistsById[p.psychologist_id]}` : ''}`,
      subtitle: 'Sent by the therapist. Clients see the old profile until it is approved.',
    }),
  }));
  const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
  return [...items.sort(newestFirst).slice(0, INBOX_MAX), ...openPrices, ...openProfiles].sort(newestFirst);
}

/** The keys out of `keys` this person has already seen. Before migration 0038: none. */
async function seenKeys(userId, keys) {
  if (!keys.length) return new Set();
  let data;
  try {
    data = await fetchAllByIds(keys, (part) => supabaseAdmin.from('admin_inbox_seen').select('item_key')
      .eq('user_id', userId).in('item_key', part).order('item_key'), { key: 'item_key' });
  } catch (error) {
    if (!isMissingTable(error)) console.warn('[adminShell] inbox read state unavailable:', error.code || error.message);
    return new Set();
  }
  return new Set(data.map((r) => r.item_key));
}

async function unreadCount(userId, now) {
  const items = await inboxItems(userId, { detail: false, now });
  const seen = await seenKeys(userId, items.map((i) => i.key));
  return items.filter((i) => !seen.has(i.key)).length;
}

/* -------------------------------------------------------------- handlers */

const COUNT_KEYS = ['tasksOpen', 'inboxUnread', 'rescheduleRequests', 'leadsToCall', 'sessionsToMark'];

/** GET /admin/nav-counts. A count that fails is null (the badge shows nothing), the rest still come back. */
async function navCounts(req, res) {
  const now = Date.now();
  const userId = req.user.id;
  const since = new Date(now - INBOX_DAYS * DAY_MS).toISOString();
  const jobs = [
    openTasksQuery(req.user).then(countOf),
    unreadCount(userId, now),
    countOf(rescheduleBase('id', { count: 'exact', head: true })(userId).gte('created_at', since)),
    countOf(supabaseAdmin.from('leads').select('id', { count: 'exact', head: true }).or(leadsToCallFilter(new Date(now).toISOString()))),
    countOf(sessionsToMarkQuery(now)),
  ];
  const settled = await Promise.allSettled(jobs);
  const data = {};
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') data[COUNT_KEYS[i]] = r.value;
    else {
      data[COUNT_KEYS[i]] = null;
      console.warn(`[adminShell] nav-counts: ${COUNT_KEYS[i]} failed:`, r.reason?.code || r.reason?.message || r.reason);
    }
  });
  return ok(res, data);
}

/** GET /admin/inbox */
async function getInbox(req, res) {
  try {
    const items = await inboxItems(req.user.id);
    const seen = await seenKeys(req.user.id, items.map((i) => i.key));
    return ok(res, { items: items.map((i) => ({ ...i, seen: seen.has(i.key) })) });
  } catch (error) {
    console.error('[adminShell] inbox failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not load the inbox.');
  }
}

const KEY_RE = /^(safety|refund|reschedule|lead|price|profile):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_KEYS = 200;

/** POST /admin/inbox/seen  { keys: [...] } or { all: true } */
async function markInboxSeen(req, res) {
  try {
    const body = req.body || {};
    let keys;
    if (body.all === true) {
      keys = (await inboxItems(req.user.id, { detail: false })).map((i) => i.key);
    } else if (Array.isArray(body.keys)) {
      if (body.keys.length > MAX_KEYS) return fail(res, 400, `At most ${MAX_KEYS} keys at a time.`);
      if (!body.keys.every((k) => typeof k === 'string' && KEY_RE.test(k))) return fail(res, 400, 'Unknown inbox key.');
      keys = [...new Set(body.keys)];
    } else {
      return fail(res, 400, 'Send { keys: [...] } or { all: true }.');
    }
    if (!keys.length) return ok(res, { marked: 0 });
    const seenAt = new Date().toISOString();
    const { error } = await supabaseAdmin.from('admin_inbox_seen')
      .upsert(keys.map((k) => ({ user_id: req.user.id, item_key: k, seen_at: seenAt })), { onConflict: 'user_id,item_key' });
    if (error) {
      if (isMissingTable(error)) return fail(res, 503, 'The inbox read state is not set up yet. Run supabase/migrations/0038_admin_inbox_seen.sql.');
      throw error;
    }
    return ok(res, { marked: keys.length });
  } catch (error) {
    console.error('[adminShell] inbox seen failed:', error?.code || error?.message);
    return fail(res, 500, 'Could not save what you have seen.');
  }
}

/* ---------------------------------------------------------------- search */

const SEARCH_LIMIT = 5;

/**
 * A PostgREST or() value for "column ILIKE %q%": LIKE wildcards (% _) escaped, the whole
 * pattern double-quoted so , ( ) . : in q are plain text, and \ " escaped for the quotes.
 * '*' is PostgREST's own wildcard alias and cannot be escaped, so it is dropped.
 */
function likePattern(q) {
  const like = String(q).replace(/\*/g, '').replace(/\\/g, '\\\\').replace(/[%_]/g, (c) => `\\${c}`);
  return `%${like}%`;
}
function likeValue(q) {
  return `"${likePattern(q).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** "col.ilike.<v>,col2.ilike.<v>" for every column. */
const anyIlike = (cols, q) => cols.map((c) => `${c}.ilike.${likeValue(q)}`).join(',');

/** Phone numbers are stored as typed (+91 98…, 98…): also match the bare digits. */
const digitsOf = (q) => {
  if (!/^[\d\s+()-]+$/.test(q)) return null;
  const d = q.replace(/\D/g, '');
  return d.length >= 4 && d !== q ? d : null;
};

/** Client name filter, including "First Last" across the two columns. */
function clientFilter(q) {
  const parts = [anyIlike(['first_name', 'last_name', 'child_name', 'email', 'phone_number'], q)];
  const digits = digitsOf(q);
  if (digits) parts.push(anyIlike(['phone_number'], digits));
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    parts.push(`and(first_name.ilike.${likeValue(words[0])},last_name.ilike.${likeValue(words.slice(1).join(' '))})`);
  }
  return parts.join(',');
}

const CLIENT_COLS = 'id, user_id, first_name, last_name, child_name, email, phone_number';

async function searchClients(q) {
  const [byClient, byUser] = await Promise.all([
    supabaseAdmin.from('clients').select(CLIENT_COLS).is('erased_at', null).or(clientFilter(q))
      .order('created_at', { ascending: false }).limit(SEARCH_LIMIT * 4),
    // The login email lives on users; clients.email is often empty.
    supabaseAdmin.from('users').select('id, email').eq('role', 'client').ilike('email', likePattern(q))
      .limit(SEARCH_LIMIT),
  ]);
  if (byClient.error) throw byClient.error;
  const out = [...(byClient.data || [])];
  const emailByUser = Object.fromEntries((byUser.data || []).map((u) => [u.id, u.email]));
  const missingUserIds = Object.keys(emailByUser).filter((uid) => !out.some((c) => c.user_id === uid));
  if (missingUserIds.length) {
    const { data } = await supabaseAdmin.from('clients').select(CLIENT_COLS).in('user_id', missingUserIds).limit(SEARCH_LIMIT);
    out.push(...(data || []));
  }
  return out.map((c) => ({ ...c, email: c.email || emailByUser[c.user_id] || null }));
}

const clientResult = (c) => ({
  id: c.id,
  userId: c.user_id || null,
  label: getClientDisplayName(c, 'Client'),
  sublabel: [c.phone_number, c.email].filter(Boolean).join(' · ') || null,
  href: `/admin/users?open=${c.id}`,
});

/** GET /admin/search?q= */
async function search(req, res) {
  const raw = req.query.q;
  if (Array.isArray(raw)) return fail(res, 400, 'One search at a time.');
  // '*' is PostgREST's wildcard alias and cannot be escaped: dropped (see likePattern).
  const q = String(raw || '').replace(/\*/g, '').trim().slice(0, 100);
  const empty = { clients: [], bookings: [], leads: [], therapists: [] };
  if (q.length < 2) return ok(res, empty);

  try {
    const digits = digitsOf(q);
    const leadFilter = [anyIlike(['name', 'email', 'phone'], q), digits && anyIlike(['phone'], digits)].filter(Boolean).join(',');
    const therapistFilter = [
      anyIlike(['first_name', 'last_name', 'email', 'phone'], q),
      digits && anyIlike(['phone'], digits),
      q.includes(' ') && `and(first_name.ilike.${likeValue(q.split(/\s+/)[0])},last_name.ilike.${likeValue(q.split(/\s+/).slice(1).join(' '))})`,
    ].filter(Boolean).join(',');

    const [clientRows, leadsRes, therapistsRes] = await Promise.all([
      searchClients(q),
      supabaseAdmin.from('leads').select('id, name, phone, email, stage, source, created_at').or(leadFilter)
        .order('created_at', { ascending: false }).limit(SEARCH_LIMIT),
      supabaseAdmin.from('psychologists').select('id, first_name, last_name, email, phone, designation, is_active').or(therapistFilter)
        .order('first_name', { ascending: true }).limit(SEARCH_LIMIT),
    ]);
    if (leadsRes.error) throw leadsRes.error;
    if (therapistsRes.error) throw therapistsRes.error;

    // Bookings: the matching clients' sessions, latest first.
    let bookings = [];
    const clientById = Object.fromEntries(clientRows.map((c) => [c.id, c]));
    const clientIds = Object.keys(clientById);
    if (clientIds.length) {
      const { data, error } = await supabaseAdmin.from('sessions')
        .select('id, client_id, psychologist_id, scheduled_date, scheduled_time, status, session_type, psychologist:psychologists!sessions_psychologist_id_fkey(first_name, last_name)')
        .in('client_id', clientIds)
        .order('scheduled_date', { ascending: false }).order('scheduled_time', { ascending: false })
        .limit(SEARCH_LIMIT);
      if (error) throw error;
      bookings = (data || []).map((s) => {
        const therapist = Array.isArray(s.psychologist) ? s.psychologist[0] : s.psychologist;
        return {
          id: s.id,
          clientId: s.client_id,
          label: `${getClientDisplayName(clientById[s.client_id], 'Client')} with ${therapist ? getPsychologistDisplayName(therapist, 'therapist') : 'therapist'}`,
          sublabel: [s.scheduled_date, String(s.scheduled_time || '').slice(0, 5), String(s.status || '').replace(/_/g, ' ')].filter(Boolean).join(' · '),
          href: `/admin/bookings?open=${s.id}`,
        };
      });
    }

    return ok(res, {
      clients: clientRows.slice(0, SEARCH_LIMIT).map(clientResult),
      bookings,
      leads: (leadsRes.data || []).map((l) => ({
        id: l.id,
        label: l.name || l.phone || l.email || 'Lead',
        sublabel: [String(l.stage || '').replace(/_/g, ' '), sourceLabel(l.source), l.phone].filter(Boolean).join(' · '),
        href: `/admin/leads?open=${l.id}`,
      })),
      therapists: (therapistsRes.data || []).map((p) => ({
        id: p.id,
        label: getPsychologistDisplayName(p, 'Therapist'),
        sublabel: [p.designation, p.is_active === false ? 'inactive' : null, p.email].filter(Boolean).join(' · ') || null,
        href: `/admin/therapists?open=${p.id}`,
      })),
    });
  } catch (error) {
    console.error('[adminShell] search failed:', error?.code || error?.message);
    return fail(res, 500, 'Search failed. Please try again.');
  }
}

module.exports = { navCounts, getInbox, markInboxSeen, search, likePattern, likeValue, inboxItems, COUNT_KEYS };
