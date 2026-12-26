/**
 * Daily Overbooking Crawler
 * ---------------------------------------------------------------------------
 * Runs once a day (early morning IST) and scans EVERY therapist for same-slot
 * double-bookings across all future dates. A slot is "overbooked" when 2+ ACTIVE
 * sessions share the same psychologist_id + scheduled_date + scheduled_time.
 *
 * It emails a report to OVERBOOKING_ALERT_EMAIL (unset: COMPANY_ADMIN_EMAIL; neither: none sent)
 * ONLY when at least one overbooking is found. If everything is clean, no email is
 * sent (silent success).
 */

const env = require('../config/env');
const { supabaseAdmin } = require('../config/supabase');
const emailService = require('../utils/emailService');
const { fetchAll, fetchAllByIds } = require('../utils/fetchAll');
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { toMinutes } = require('../utils/sessionSlots');
const { bookedMinutes } = require('../utils/sessionMeetDuration');
// Names and addresses in the alert go through the one HTML escaper (story 12.2, requirement 5).
const { escapeHtml } = require('../utils/escapeHtml');

dayjs.extend(utc);
dayjs.extend(timezone);

const ALERT_EMAIL = env.OVERBOOKING_ALERT_EMAIL || env.COMPANY_ADMIN_EMAIL || '';
const ACTIVE_STATUSES = ['booked', 'rescheduled', 'reschedule_requested', 'confirmed', 'scheduled', 'upcoming'];

class OverbookingCrawlerService {
  constructor() {
    this.isRunning = false;
  }

  /**
   * Scan all therapists for future same-slot double-bookings.
   * @returns {Promise<Array>} list of clash groups (each is an array of sessions)
   */
  async findOverbookings() {
    const today = dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD');

    // A failed page fails the scan: part of the sessions would look like a clean day (story 5.6)
    const sessions = await fetchAll(() => supabaseAdmin
      .from('sessions')
      .select('id, client_id, psychologist_id, package_id, scheduled_date, scheduled_time, status, source, session_type, duration_minutes')
      .gte('scheduled_date', today)
      .in('status', ACTIVE_STATUSES)
      .not('psychologist_id', 'is', null)
      .not('scheduled_time', 'is', null)
      .order('id')).catch((error) => { throw new Error(`Overbooking query failed: ${error.message}`); });

    // Sessions differ in length (individual 50 min, couple 80 min), so a clash
    // is any overlap on the same day — not only an identical start time.
    const packages = await fetchAllByIds(sessions.map((s) => s.package_id), (part) => supabaseAdmin
      .from('packages').select('id, package_type').in('id', part).order('id'));
    const typeOf = new Map(packages.map((p) => [p.id, p.package_type]));

    const byDay = new Map();
    for (const s of sessions || []) {
      const start = toMinutes(s.scheduled_time);
      if (start == null) continue;
      const key = `${s.psychologist_id}|${s.scheduled_date}`;
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push({ s, start, end: start + bookedMinutes({ packageType: typeOf.get(s.package_id), sessionType: s.session_type, durationMinutes: s.duration_minutes }) });
    }

    const clashes = [];
    for (const list of byDay.values()) {
      list.sort((a, b) => a.start - b.start);
      let group = [list[0]];
      let groupEnd = list[0].end;
      for (const item of list.slice(1)) {
        if (item.start < groupEnd) {
          group.push(item);
          groupEnd = Math.max(groupEnd, item.end);
        } else {
          if (group.length > 1) clashes.push(group.map((g) => g.s));
          group = [item];
          groupEnd = item.end;
        }
      }
      if (group.length > 1) clashes.push(group.map((g) => g.s));
    }
    // Sort chronologically for a readable report
    clashes.sort((a, b) =>
      (a[0].scheduled_date + a[0].scheduled_time).localeCompare(b[0].scheduled_date + b[0].scheduled_time)
    );
    return { clashes, scanned: (sessions || []).length };
  }

  /**
   * Resolve psychologist + client names/contacts for the clashing rows.
   */
  async hydrate(clashes) {
    const flat = clashes.flat();
    const [psychs, clients] = await Promise.all([
      fetchAllByIds(flat.map((s) => s.psychologist_id), (part) => supabaseAdmin
        .from('psychologists').select('id, first_name, last_name, email').in('id', part).order('id')),
      fetchAllByIds(flat.map((s) => s.client_id), (part) => supabaseAdmin
        .from('clients').select('id, first_name, last_name, phone_number, user:users(email)').in('id', part).order('id')),
    ]);

    const pMap = new Map(psychs.map((p) => [p.id, p]));
    const cMap = new Map(clients.map((c) => [c.id, c]));
    return { pMap, cMap };
  }

  buildEmail(clashes, pMap, cMap, scanned) {
    return {
      subject: `🚨 Overbooking Alert: ${clashes.length} double-booked slot(s)`,
      html: this.buildEmailHtml(clashes, pMap, cMap, scanned),
    };
  }

  buildEmailHtml(clashes, pMap, cMap, scanned) {
    const fmtPsych = (id) => {
      const p = pMap.get(id);
      return p ? `${escapeHtml([p.first_name, p.last_name].filter(Boolean).join(' '))}${p.email ? ` &lt;${escapeHtml(p.email)}&gt;` : ''}` : escapeHtml(id);
    };
    const fmtClient = (s) => {
      const c = cMap.get(s.client_id);
      if (!c) return '(no client)';
      const email = Array.isArray(c.user) ? c.user?.[0]?.email : c.user?.email;
      return `${escapeHtml([c.first_name, c.last_name].filter(Boolean).join(' '))}${c.phone_number ? ` · ${escapeHtml(c.phone_number)}` : ''}${email ? ` · ${escapeHtml(email)}` : ''}`;
    };

    const blocks = clashes.map((g, i) => {
      const { psychologist_id, scheduled_date, scheduled_time } = g[0];
      const rows = g.map((s) => `
        <li style="margin:4px 0;">
          <strong>${escapeHtml(s.scheduled_time)} · ${fmtClient(s)}</strong>
          <span style="color:#6b7280;"> — status: ${escapeHtml(s.status)} · source: ${escapeHtml(s.source || '-')} · session: ${escapeHtml(s.id)}</span>
        </li>`).join('');
      return `
        <div style="margin:0 0 18px 0;padding:14px 16px;border:1px solid #fecaca;background:#fef2f2;border-radius:10px;">
          <div style="font-weight:700;color:#b91c1c;">#${i + 1} · ${fmtPsych(psychologist_id)}</div>
          <div style="color:#111827;margin:2px 0 8px 0;">${scheduled_date} at ${scheduled_time} — <strong>${g.length} overlapping sessions</strong></div>
          <ul style="margin:0;padding-left:18px;color:#111827;">${rows}</ul>
        </div>`;
    }).join('');

    return `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;">
        <h2 style="color:#b91c1c;margin:0 0 6px 0;">🚨 Overbooking Alert — ${clashes.length} slot(s) double-booked</h2>
        <p style="color:#6b7280;margin:0 0 16px 0;">
          Daily crawler scanned ${scanned} active future sessions on
          ${dayjs().tz('Asia/Kolkata').format('DD MMM YYYY, HH:mm')} IST and found the following clashes:
        </p>
        ${blocks}
        <p style="color:#9ca3af;font-size:12px;margin-top:18px;">
          Sessions are flagged when 2+ active sessions for the same therapist overlap on the same day
          (individual 50 min, couple 1 h 20 min) — not only when they start at the same time.
          This is an automated message from the Koott overbooking crawler.
        </p>
      </div>`;
  }

  /**
   * Run the crawl once. Sends an email only if overbookings are found.
   * success: false when it could not look, or could not tell: a double booking may stand unseen.
   */
  async run() {
    if (this.isRunning) {
      console.log('⏭️  Overbooking crawler already running, skipping...');
      return { clashes: 0 };
    }
    this.isRunning = true;
    console.log('🕷️  [OverbookingCrawler] Scanning all therapists for future overbookings...');
    try {
      const { clashes, scanned } = await this.findOverbookings();

      if (clashes.length === 0) {
        console.log(`✅ [OverbookingCrawler] No overbookings found (scanned ${scanned} sessions). No email sent.`);
        return { clashes: 0, scanned };
      }

      if (!ALERT_EMAIL) {
        console.warn(`⚠️ [OverbookingCrawler] Found ${clashes.length} overbooked slot(s); no OVERBOOKING_ALERT_EMAIL or COMPANY_ADMIN_EMAIL to send them to.`);
        return { clashes: clashes.length, scanned };
      }
      console.log(`🚨 [OverbookingCrawler] Found ${clashes.length} overbooked slot(s). Emailing ${ALERT_EMAIL}...`);
      const { pMap, cMap } = await this.hydrate(clashes);

      try {
        await emailService.sendCustomEmail({
          to: ALERT_EMAIL,
          about: { kind: 'Overbooking alert to staff' },
          ...this.buildEmail(clashes, pMap, cMap, scanned),
        });
        console.log(`✅ [OverbookingCrawler] Alert email sent to ${ALERT_EMAIL}`);
      } catch (mailErr) {
        console.error('❌ [OverbookingCrawler] Failed to send alert email:', mailErr.message || mailErr);
        return { success: false, reason: 'the alert was not sent', clashes: clashes.length, scanned };
      }

      return { clashes: clashes.length, scanned };
    } catch (err) {
      console.error('❌ [OverbookingCrawler] error:', err.message || err);
      return { success: false, reason: 'the sessions could not be checked', clashes: 0, error: err.message || String(err) };
    } finally {
      this.isRunning = false;
    }
  }

  /** Manual trigger (for testing / admin use). */
  async trigger() {
    console.log('🕷️  Manually triggering overbooking crawler...');
    return this.run();
  }
}

module.exports = new OverbookingCrawlerService();
