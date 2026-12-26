/**
 * The functions of 0063_refund_and_booking_guards.sql, and book_by_staff of 0071_daily_tools.sql, over in-memory tables, for both test
 * databases (fakeSupabase.cjs and pagedDatabase.cjs). They follow the SQL line by line; the SQL
 * itself is proved on Postgres (deploy/local-aws/guardsProof.js, dailyToolsProof.js). Each runs without an await
 * inside, so two calls never interleave, which is what its locks give.
 *
 *   guards({ table, insert, stamp })
 *     table(name)       the live rows       insert(name, row)  adds one, answers it (may throw)
 *     stamp(row)        the new updated_at of a session that is changed
 */
const crypto = require('crypto');

const FREE = ['cancelled', 'canceled', 'no_show', 'noshow'];
const ENDED = ['cancelled', 'canceled', 'refunded', 'refund_request'];
const LIVE = ['booked', 'rescheduled', 'confirmed', 'scheduled', 'upcoming'];
const OFF = [...FREE, 'refunded', 'refund_request', 'on_hold'];
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const same = (a, b) => (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));
const paise = (v) => Math.round(Number(v || 0) * 100);
const hm = (t) => (t ? String(t).slice(0, 5).padStart(5, '0') : null);
const nowIso = () => new Date().toISOString();
const moment = (v) => (v == null ? null : `${Date.parse(v)}|${((/\.\d{3}(\d{1,3})/.exec(String(v)) || [])[1] || '').padEnd(3, '0')}`);

function guards({ table, insert, stamp = nowIso, keep = () => false }) {
  const requests = () => table('refund_requests');
  const find = (name, id) => (id == null ? null : table(name).find((r) => same(r.id, id)) || null);
  const ofPayment = (row) => requests().filter((o) => o.id !== row.id && ['processing', 'refunded'].includes(o.status)
    && ((row.payment_id && o.payment_id === row.payment_id) || (row.razorpay_payment_id && o.razorpay_payment_id === row.razorpay_payment_id)));
  const usesPlace = (s) => {
    if (!FREE.includes(s.status)) return true;
    const mine = requests().filter((r) => r.session_id === s.id);
    return mine.some((r) => r.status !== 'rejected') || (['staff', 'share'].includes(s.package_cancel_rule) && !mine.length);
  };
  const setStatus = (id, from, status) => {
    const s = find('sessions', id);
    if (s && from.includes(s.status)) Object.assign(s, { status, updated_at: stamp(s) });
  };
  const stateOf = (session, withPayments) => {
    const mine = requests().filter((r) => r.session_id === session.id);
    if (mine.some((r) => ['processing', 'refunded'].includes(r.status))) return 'sent';
    if (withPayments) {
      const purchase = find('client_packages', session.package_group_id);
      const ids = [session.payment_id, purchase?.payment_id, find('sessions', purchase?.first_session_id)?.payment_id].filter(Boolean);
      if (table('payments').some((p) => (ids.includes(p.id) || p.session_id === session.id) && p.status === 'refunded'
        && !String(p.notes || '').startsWith('No-show reschedule fee'))) return 'sent';
    }
    return mine.some((r) => ['pending', 'failed'].includes(r.status)) ? 'open' : null;
  };
  const isFee = (p) => String(p.notes || '').startsWith('No-show reschedule fee');
  const purchaseRefunded = (group) => {
    const purchase = find('client_packages', group);
    const first = find('sessions', purchase?.first_session_id);
    const id = purchase?.payment_id || first?.payment_id
      || (purchase?.first_session_id && table('payments').find((p) => same(p.session_id, purchase.first_session_id) && !isFee(p))?.id)
      || table('sessions').find((s) => s.package_group_id && same(s.package_group_id, group) && s.payment_id)?.payment_id;
    return find('payments', id)?.status === 'refunded';
  };
  let tries = 0;

  const F = {
    package_places_used: (a) => table('sessions').filter((s) => s.package_group_id && same(s.package_group_id, a.p_group)
      && (a.p_except == null || !same(s.id, a.p_except)) && usesPlace(s)).length,

    claim_refund: (a) => {
      const row = find('refund_requests', a.p_request_id);
      if (!row) return { ok: false, reason: 'not_found' };
      if (!['pending', 'failed'].includes(row.status)) return { ok: false, reason: 'status', status: row.status };
      if (!a.p_decided_by && row.slot_taken !== true && (row.package_rule === 'staff' || !row.session_id)) return { ok: false, reason: 'needs_staff' };
      const session = find('sessions', row.session_id);
      if (session && !OFF.includes(session.status) && !(a.p_by_hand && row.source === 'client_request')) return { ok: false, reason: 'session_live', status: session.status };
      const paid = Number(find('payments', row.payment_id)?.amount) || Number(row.amount_paid);
      const others = ofPayment(row);
      const extra = (a.p_outside || []).filter((x) => !others.some((o) => o.razorpay_refund_id === x.id
        || (o.status === 'processing' && !o.razorpay_refund_id && o.id === x.request_id)));
      const left = paise(paid) - others.reduce((n, o) => n + paise(o.amount_refunded ?? o.amount_suggested), 0) - extra.reduce((n, x) => n + paise(x.amount), 0);
      if (!(a.p_amount > 0) || paise(a.p_amount) > left) return { ok: false, reason: 'too_much', left: Math.max(left, 0) / 100 };
      const now = nowIso();
      tries += 1;
      const key = a.p_by_hand || (row.razorpay_status === 'not_sent' && row.refund_key) ? row.refund_key ?? null : `${row.id}-${tries}`;
      Object.assign(row, {
        status: a.p_by_hand ? 'refunded' : 'processing', amount_refunded: a.p_amount, refunded_at: a.p_by_hand ? now : null, decided_by: a.p_decided_by,
        decided_at: now, decision_note: a.p_note, failure_reason: null, razorpay_refund_id: null, razorpay_status: a.p_by_hand ? null : 'sending', refund_key: key, updated_at: now,
      });
      if (a.p_by_hand) setStatus(row.session_id, [...FREE, 'refund_request', ...(row.source === 'client_request' ? LIVE : [])], 'refunded');
      return { ok: true, request: clone(row) };
    },

    settle_refund: (a) => {
      let row = requests().find((r) => r.razorpay_refund_id && r.razorpay_refund_id === a.p_refund_id) || null;
      const known = Boolean(row);
      row = row || find('refund_requests', a.p_request_id);
      if (!row) return { ok: false, reason: 'not_found' };
      const now = nowIso();
      const done = a.p_status === 'processed' ? 'refunded' : 'processing';
      const nothing = () => ({ ok: true, what: 'known', first: false, request: clone(row) });
      const failed = {
        razorpay_status: 'failed', amount_refunded: null, refunded_at: null, updated_at: now,
        failure_reason: 'Razorpay could not complete the refund (refund.failed). Try again, or refund by hand.',
      };
      let what = 'known';
      if (known) {
        if (row.razorpay_status === 'failed') return nothing();
        if (a.p_status === 'failed') {
          Object.assign(row, failed, { status: row.requested_by_type === 'razorpay' ? 'rejected' : 'failed' });
          what = 'failed';
        } else if (done === 'refunded') {
          Object.assign(row, { status: 'refunded', razorpay_status: 'processed', amount_refunded: a.p_amount ?? row.amount_refunded, refunded_at: row.refunded_at || now, failure_reason: null, updated_at: now });
        }
      } else {
        const thisTry = !a.p_key || !row.refund_key || a.p_key === row.refund_key;
        const waiting = row.status === 'processing' && !row.razorpay_refund_id && thisTry;
        if (a.p_status === 'failed') {
          if (!waiting || (a.p_key || null) !== (row.refund_key || null)) return nothing();
          Object.assign(row, failed, { status: 'failed', razorpay_refund_id: a.p_refund_id });
          what = 'failed';
        } else {
          const session = find('sessions', row.session_id);
          const open = ['pending', 'failed'].includes(row.status) && (!row.razorpay_refund_id || row.razorpay_status === 'failed') && !(session && !OFF.includes(session.status));
          if (waiting || open) {
            Object.assign(row, {
              status: done, razorpay_refund_id: a.p_refund_id, razorpay_status: a.p_status, amount_refunded: a.p_amount ?? row.amount_refunded ?? row.amount_suggested,
              refunded_at: done === 'refunded' ? now : null, failure_reason: null, updated_at: now,
            });
            what = 'request';
          } else {
            const { payment_id, client_id, psychologist_id, razorpay_payment_id, currency, amount_paid } = row; // eslint-disable-line camelcase
            row = insert('refund_requests', {
              session_id: null, payment_id, client_id, psychologist_id, razorpay_payment_id, currency, amount_paid, amount_suggested: a.p_amount, amount_refunded: a.p_amount,
              source: 'system', reason: `Razorpay sent this refund too, while its request ${row.id} was already settled. Please check it with the client.`,
              requested_by_type: 'razorpay', status: done, razorpay_refund_id: a.p_refund_id, razorpay_status: a.p_status, refunded_at: done === 'refunded' ? now : null, updated_at: now,
            });
            what = 'extra';
          }
        }
      }
      const payment = find('payments', row.payment_id);
      if (what === 'failed') {
        if (payment?.status === 'refunded') Object.assign(payment, { status: 'success', updated_at: now });
        setStatus(row.session_id, ['refunded'], 'canceled');
      } else {
        setStatus(row.session_id, [...FREE, 'refund_request'], 'refunded');
        if (payment && payment.status !== 'refunded' && Number(payment.amount) > 0) {
          const back = requests().filter((o) => o.payment_id === payment.id && (o.status === 'refunded' || (o.status === 'processing' && o.razorpay_refund_id)));
          if (paise(payment.amount) <= back.reduce((n, o) => n + paise(o.amount_refunded), 0)) Object.assign(payment, { status: 'refunded', updated_at: now });
        }
      }
      return { ok: true, what, first: ['request', 'extra'].includes(what), request: clone(row) };
    },

    open_payment_refund: (a) => {
      if (!find('payments', a.p_payment_id)) return { ok: false, reason: 'not_found' };
      const there = takenSlot(a.p_payment_id);
      if (there?.status === 'rejected') return { ok: false, reason: 'closed', request: clone(there) };
      if (there) return { ok: true, created: false, request: clone(there) };
      const booked = table('sessions').find((s) => s.payment_id === a.p_payment_id && !['cancelled', 'canceled', 'refunded'].includes(s.status));
      if (booked) return { ok: false, reason: 'booked', session_id: booked.id };
      const order = find('payments', a.p_payment_id).razorpay_order_id;
      if (table('sessions').some((s) => s.payment_id === a.p_payment_id) || table('client_packages').some((c) => c.payment_id === a.p_payment_id)
        || (order && table('slot_locks').some((l) => l.order_id === order && l.status === 'SESSION_CREATED'))
        || requests().some((r) => r.payment_id === a.p_payment_id && r.requested_by_type !== 'razorpay')) return { ok: false, reason: 'was_booked' };
      const row = insert('refund_requests', {
        status: 'pending', currency: 'INR', ...clone(a.p_request), session_id: null, payment_id: a.p_payment_id, source: 'system', requested_by_type: 'system', slot_taken: true, taken_email_staff: 'to send', taken_email_client: 'to send', updated_at: nowIso(),
      });
      return { ok: true, created: true, request: clone(row) };
    },

    cancel_package_session: (a) => {
      const session = find('sessions', a.p_session_id);
      if (!session) return { ok: false, reason: 'not_found' };
      if (a.p_live && !a.p_live.includes(session.status)) return { ok: false, reason: 'not_live', status: session.status };
      let open = requests().filter((r) => r.session_id === session.id && r.status !== 'rejected').at(-1) || null;
      if (open?.status === 'refunded') return { ok: false, reason: 'refunded', status: session.status };
      let rule = a.p_rule;
      if (!open && a.p_group && a.p_total != null && F.package_places_used({ p_group: a.p_group, p_except: session.id }) >= a.p_total) rule = 'give_back';
      Object.assign(session, { ...(session.status === a.p_status ? {} : { updated_at: stamp(session) }), status: a.p_status, package_cancel_rule: rule });
      const created = !open && rule !== 'give_back' && Boolean(a.p_request);
      if (created) {
        let share = paise(a.p_request.amount_suggested);
        if (share > 0 && a.p_total > 1) {
          const asked = requests().filter((r) => r.payment_id === a.p_request.payment_id && r.session_id && r.session_id !== session.id && r.status !== 'rejected');
          const left = paise(a.p_request.amount_paid) - asked.reduce((n, r) => n + paise(r.amount_refunded ?? r.amount_suggested), 0);
          if (Math.abs(left - share) <= a.p_total && (asked.length === a.p_total - 1 || share > left)) share = left;
        }
        open = insert('refund_requests', {
          status: 'pending', source: 'staff', currency: 'INR', updated_at: nowIso(), ...clone(a.p_request), amount_suggested: share / 100, session_id: session.id, package_rule: rule,
        });
      }
      return { ok: true, rule, created, request: clone(open) };
    },

    change_session: (a) => {
      const s = find('sessions', a.p_id);
      if (!s) return { ok: false, reason: 'not_found' };
      const was = a.p_was || {};
      const other = ('status' in was && !same(s.status, was.status))
        || ('status_in' in was && !(was.status_in || []).includes(s.status))
        || ('psychologist_id' in was && !same(s.psychologist_id, was.psychologist_id))
        || ('scheduled_date' in was && !same(s.scheduled_date, was.scheduled_date))
        || ('scheduled_time' in was && hm(s.scheduled_time) !== hm(was.scheduled_time))
        || ('updated_at' in was && moment(s.updated_at) !== moment(was.updated_at));
      if (other) return { ok: false, reason: 'session_changed', status: s.status };
      if (a.p_delete) {
        const state = stateOf(s, true);
        if (state) return { ok: false, reason: state === 'sent' ? 'refunded' : 'refund_open' };
        table('client_packages').filter((c) => same(c.first_session_id, s.id) && c.first_session_id).forEach((c) => {
          c.first_session_id = table('sessions').find((o) => o !== s && o.package_group_id && o.package_group_id === c.id)?.id ?? null;
        });
        table('sessions').splice(table('sessions').indexOf(s), 1);
        return { ok: true, row: clone(s) };
      }
      const from = s.status;
      const patch = clone(a.p_patch) || {};
      const to = 'status' in patch ? patch.status : from;
      if (((!same(to, from) && !ENDED.includes(to)) || ('psychologist_id' in patch && !same(patch.psychologist_id, s.psychologist_id)))
        && stateOf(s, [...ENDED, ...FREE].includes(from)) === 'sent') return { ok: false, reason: 'refunded' };
      const group = 'package_group_id' in patch ? patch.package_group_id : s.package_group_id;
      const regrouped = !same(group, s.package_group_id) || ('package_id' in patch && !same(patch.package_id, s.package_id));
      if ((regrouped || FREE.includes(from))
        && (![...FREE, ...ENDED].includes(to) || (regrouped && requests().some((r) => r.session_id === s.id && r.status !== 'rejected')))) {
        const purchase = find('client_packages', group);
        const total = purchase?.total_sessions ?? purchase?.session_count ?? s.session_count;
        if (group && total != null && F.package_places_used({ p_group: group, p_except: s.id }) >= total) return { ok: false, reason: 'no_place' };
        if (group && !same(group, s.package_group_id) && purchaseRefunded(group)) return { ok: false, reason: 'purchase_refunded' };
      }
      if (ENDED.includes(from) && !ENDED.includes(to)) patch.package_cancel_rule = null;
      if (Object.keys(patch).length) {
        const twin = ['booked', 'scheduled', 'confirmed', 'rescheduled'];
        const next = { ...s, ...patch };
        if (twin.includes(next.status) && next.psychologist_id && next.scheduled_time && table('sessions').some((o) => o !== s && twin.includes(o.status)
          && same(o.psychologist_id, next.psychologist_id) && same(o.scheduled_date, next.scheduled_date) && hm(o.scheduled_time) === hm(next.scheduled_time))) {
          throw { code: '23505', message: 'duplicate key value violates unique constraint "sessions_no_double_booking"' }; // eslint-disable-line no-throw-literal
        }
        const kindOf = () => `${/couple|cpl/i.test(s.session_type || '')}|${s.session_count}`;
        const kind = kindOf();
        Object.assign(s, patch, keep() ? { updated_at: stamp(s) } : {});
        // The trigger sessions_became_couple_package of 0071.
        if (/couple|cpl/i.test(s.session_type || '') && s.session_count > 1 && kind !== kindOf()) F.forget_old_rate({ p_session_id: s.id });
      }
      let withdrawn = 0;
      if ([...ENDED, ...FREE].includes(from) && !same(to, from) && !ENDED.includes(to)) {
        requests().filter((r) => r.session_id === s.id && ['pending', 'failed'].includes(r.status)).forEach((r) => {
          withdrawn += 1;
          Object.assign(r, { status: 'rejected', decided_at: nowIso(), updated_at: nowIso(), decision_note: FREE.includes(to) ? 'Withdrawn: the session is a no-show now' : 'Withdrawn: the session is booked again' });
        });
      }
      return { ok: true, row: clone(s), withdrawn };
    },

    claim_therapist_time: (a) => {
      const w = a.p_write;
      const mine = (r) => same(r.psychologist_id, a.p_therapist) && r.psychologist_id && r.scheduled_time && r.scheduled_date >= a.p_from && r.scheduled_date <= a.p_to;
      const busy = [
        ...table('sessions').filter((s) => mine(s) && a.p_session_statuses.includes(s.status)).map((s) => `s|${s.id}|${s.scheduled_date}|${hm(s.scheduled_time)}|${s.package_id || ''}|${s.session_type || ''}|${s.duration_minutes ?? ''}`),
        ...table('assessment_sessions').filter((s) => mine(s) && ['booked', 'reserved', 'rescheduled', 'reschedule_requested'].includes(s.status)).map((s) => `a|${s.id}|${s.scheduled_date}|${hm(s.scheduled_time)}`),
        ...table('slot_locks').filter((s) => mine(s) && a.p_lock_statuses.includes(s.status) && new Date(s.slot_expires_at) > new Date(a.p_now)).map((s) => `l|${s.id}|${s.scheduled_date}|${hm(s.scheduled_time)}`),
      ];
      if (busy.some((k) => !(a.p_seen || []).includes(k))) return { ok: false, reason: 'changed' };
      if (w.group && F.package_places_used({ p_group: w.group, p_except: w.id }) >= w.total) return { ok: false, reason: 'no_place' };
      if (w.group && purchaseRefunded(w.group)) return { ok: false, reason: 'purchase_refunded' };
      if (w.table === 'sessions' && w.id) return F.change_session({ p_id: w.id, p_patch: w.row, p_was: w.was });
      if (!w.id) {
        if (w.table === 'sessions' && w.row.payment_id && takenSlot(w.row.payment_id)) return { ok: false, reason: 'payment_refunding' };
        if (w.table === 'sessions' && w.row.payment_id && table('sessions').some((s) => s.payment_id === w.row.payment_id
          && (!s.package_group_id || !same(s.package_group_id, w.row.package_group_id || null)))) return { ok: false, reason: 'payment_used' };
        return { ok: true, row: clone(insert(w.table, clone(w.row))) };
      }
      const row = find('assessment_sessions', w.id);
      const was = w.was || {};
      if (!row || !same(row.status, was.status) || !same(row.psychologist_id, was.psychologist_id) || !same(row.scheduled_date, was.scheduled_date) || hm(row.scheduled_time) !== hm(was.scheduled_time)) return { ok: false, reason: 'session_changed' };
      Object.assign(row, clone(w.row));
      return { ok: true, row: clone(row) };
    },

    // 0079: the package put in order and its next session booked, all or nothing.
    claim_next_session: (a) => {
      const { first, numbers, ...w } = a.p_write;
      const before = clone(table('sessions').map(({ id, package_group_id: g, package_session_number: n }) => ({ id, package_group_id: g ?? null, package_session_number: n ?? null })));
      const refuse = (out) => { before.forEach((b) => Object.assign(find('sessions', b.id), b)); return out; };
      const changed = { ok: false, reason: 'package_changed' };
      const own = first && find('sessions', first);
      if (own && !own.package_group_id) own.package_group_id = w.group;
      if (first && !same(own?.package_group_id, w.group)) return refuse(changed);
      const rows = () => table('sessions').filter((s) => s.package_group_id && same(s.package_group_id, w.group));
      rows().forEach((s) => { if (s.package_session_number == null && numbers?.[s.id]) s.package_session_number = numbers[s.id]; });
      const used = (except) => F.package_places_used({ p_group: w.group, p_except: except });
      if (rows().some((s) => s.package_session_number === w.row.package_session_number && used(null) > used(s.id))) return refuse(used(null) >= w.total ? { ok: false, reason: 'no_place' } : changed);
      if (table('payments').some((p) => p.status === 'refunded' && !String(p.notes || '').startsWith('No-show reschedule fee') && rows().some((s) => same(s.id, p.session_id || '')))) return refuse({ ok: false, reason: 'purchase_refunded' });
      const out = F.claim_therapist_time({ ...a, p_write: w });
      return out.ok ? out : refuse(out);
    },

    forget_old_rate: (a) => {
      const rows = table('commission_history');
      const old = rows.filter((r) => r.session_id === a.p_session_id && String(r.payment_status || '').toLowerCase() !== 'paid' && !/MANUAL_COMMISSION_EDIT|\|SEQ:/.test(r.notes || ''));
      old.forEach((r) => rows.splice(rows.indexOf(r), 1));
      return old.length;
    },

    // Refused or failed, everything it added goes again, as Postgres undoes it.
    book_by_staff: (a) => {
      const w = a.p_work;
      const names = ['manual_booking_requests', 'packages', 'payments', 'sessions', 'client_packages'];
      const before = names.map((n) => table(n).length);
      const undo = () => names.forEach((n, i) => { table(n).length = before[i]; });
      const refuse = (reason) => { undo(); return { ok: false, reason }; };
      const group = w.join && w.join.total > 1 ? w.join.id : null;
      const seen = [...(a.p_seen || [])];
      const rows = [];
      try {
        const there = a.p_key && table('manual_booking_requests').find((r) => r.request_key === a.p_key);
        if (there) return { ok: false, reason: 'repeat', request: clone(there) };
        if (a.p_key) insert('manual_booking_requests', { request_key: a.p_key, created_by: a.p_created_by, session_id: null, completed_at: null, steps: [], finished_at: null });
        if (w.package) insert('packages', clone(w.package));
        insert('payments', clone(w.payment));
        for (const { row, from, to, live } of w.sessions) {
          let written;
          if (live) {
            const claim = F.claim_therapist_time({
              p_therapist: row.psychologist_id, p_from: from, p_to: to, p_session_statuses: a.p_session_statuses, p_lock_statuses: a.p_lock_statuses,
              p_now: a.p_now, p_seen: seen, p_write: { table: 'sessions', row, ...(group ? { group, total: w.join.total } : {}) },
            });
            if (!claim.ok) return refuse(claim.reason);
            written = claim.row;
          } else written = clone(insert('sessions', clone(row)));
          if (group && F.package_places_used({ p_group: group, p_except: written.id }) !== w.join.used) return refuse('changed');
          rows.push(written);
          seen.push(`s|${written.id}|${written.scheduled_date}|${hm(written.scheduled_time)}|${written.package_id || ''}|${written.session_type || ''}|${written.duration_minutes ?? ''}`);
        }
        const first = rows[0]?.id ?? null;
        find('payments', w.payment.id).session_id = first;
        if (w.purchase) insert('client_packages', { ...clone(w.purchase), first_session_id: first });
        else if (w.join) Object.assign(find('client_packages', w.join.id) || {}, { remaining_sessions: w.join.remaining, updated_at: nowIso() });
        if (a.p_key) {
          Object.assign(table('manual_booking_requests').find((r) => r.request_key === a.p_key), {
            session_id: first, kind: w.kind, answer: clone(w.answer), completed_at: nowIso(),
            work_by: w.work ? a.p_worker : null, work_until: w.work ? new Date(Date.now() + 180000).toISOString() : null, finished_at: w.work ? null : nowIso(),
          });
        }
        return { ok: true, sessions: rows };
      } catch (error) {
        undo();
        throw error;
      }
    },
  };
  function takenSlot(paymentId) {
    return requests().find((r) => r.payment_id === paymentId && r.slot_taken === true) || null;
  }
  // 0076_session_work.sql, 0085_work_of_every_booking.sql
  Object.assign(F, require('./sessionWorkModel.cjs').sessionWork({ table, claim: F.claim_therapist_time, next: F.claim_next_session }));
  return F;
}

module.exports = { guards, newId: () => crypto.randomUUID() };
