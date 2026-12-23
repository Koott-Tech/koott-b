/**
 * Job applications (table job_applications, migration 0021).
 * The careers pages post here; HR sees them in Job postings → Applications and moves
 * them through applied → interview → offer → hired | rejected. Each new application
 * creates a "Review the application" task for the HR team.
 */
const { supabaseAdmin } = require('../config/supabase');
const { isMissingTable, NOT_READY, teamByName } = require('../utils/people');
const { pagingOf, pagedRows, paginationOf } = require('../utils/listPaging');
const { isValidEmail, withinEmailMax } = require('../utils/emailAddress');

const STAGES = ['applied', 'interview', 'offer', 'hired', 'rejected'];
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
// One error envelope for every failure (story 13.3, AD-10): { success: false, message, code }.
const { fail } = require('../utils/envelope');
const handle = (res, e, what) => {
  if (isMissingTable(e)) return fail(res, 503, NOT_READY);
  console.error(`applications: ${what}:`, e?.message || e);
  return fail(res, 500, `Could not ${what}.`);
};
const url = (v) => {
  const s = String(v || '').trim();
  return /^https?:\/\/\S+$/i.test(s) ? s.slice(0, 500) : null;
};

/** The title a general application (POST /api/careers/apply, story 6.4; Q25) is filed under. */
const GENERAL_APPLICATION = 'General application';

/**
 * Store one application and give HR its review task. job null: the job is the URL's slug
 * (404 when there is none); a general application passes { id: null, title: "General application" }.
 */
async function saveApplication(req, res, job) {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 120);
  const address = String(b.email || '').trim().toLowerCase();
  const email = address.slice(0, 200);
  if (!name || !withinEmailMax(address) || !isValidEmail(email)) return fail(res, 400, 'Your name and a valid email are needed.');
  const career = job || (await jobOfSlug(req));
  if (!career) return fail(res, 404, 'That job is not open.');
  const { data, error } = await supabaseAdmin.from('job_applications').insert({
    career_id: career.id, career_title: career.title, name, email,
    phone: b.phone ? String(b.phone).slice(0, 30) : null,
    resume_url: url(b.resume_url), linkedin_url: url(b.linkedin_url),
    cover_note: b.cover_note ? String(b.cover_note).slice(0, 4000) : null,
  }).select('id').single();
  if (error) return handle(res, error, 'send your application');
  try {
    const hr = await teamByName('HR');
    await require('./tasksController').createTask({
      title: `Review the application: ${name} — ${career.title}`, assignee_type: 'team', assignee_id: hr.id,
      priority: 'normal', deadline: new Date(Date.now() + 3 * 864e5).toISOString(),
      link_type: 'application', link_id: data.id, link_label: `${name} (${career.title})`, auto_key: `application:${data.id}`,
    }, { type: 'system' });
  } catch (e) { console.warn('applications: review task not created:', e.message); }
  return ok(res, { received: true }, 201);
}

/** The job behind POST /api/careers/slug/:slug/apply (any status, as before). */
async function jobOfSlug(req) {
  const { data: career } = await supabaseAdmin.from('careers').select('id, title, status').eq('slug', req.params.slug).maybeSingle();
  return career || null;
}

/** POST /api/careers/slug/:slug/apply: an application for one job (unchanged). */
async function apply(req, res) {
  try {
    return await saveApplication(req, res, null);
  } catch (e) {
    return handle(res, e, 'send your application');
  }
}

/**
 * POST /api/careers/apply (story 6.4, requirement 4; Q25): a general application, not for a
 * listed job. Same body, limiter and checks as the job's apply; stored with career_id null and
 * career_title "General application"; HR gets the same review task. 201 { received: true }.
 */
async function applyGeneral(req, res) {
  try {
    return await saveApplication(req, res, { id: null, title: GENERAL_APPLICATION });
  } catch (e) {
    return handle(res, e, 'send your application');
  }
}

/**
 * GET /api/careers/admin/applications?stage=&career_id= → { applications, stages }, newest 500.
 * With ?page=&limit= (utils/listPaging, the CSV export) one page in a stable order plus
 * pagination: { page, limit, total }.
 */
async function list(req, res) {
  try {
    const filtered = (opts) => {
      let q = supabaseAdmin.from('job_applications').select('*', opts).order('created_at', { ascending: false });
      if (STAGES.includes(req.query.stage)) q = q.eq('stage', req.query.stage);
      if (req.query.career_id) q = q.eq('career_id', req.query.career_id);
      return q;
    };
    const paging = pagingOf(req.query);
    if (paging) {
      const { data, count, error } = await pagedRows((opts) => filtered(opts).order('id'), paging);
      if (error) return handle(res, error, 'load applications');
      return ok(res, { applications: data || [], stages: STAGES, pagination: paginationOf(paging, count) });
    }
    const { data, error } = await filtered().limit(500);
    if (error) return handle(res, error, 'load applications');
    return ok(res, { applications: data || [], stages: STAGES });
  } catch (e) {
    return handle(res, e, 'load applications');
  }
}

async function update(req, res) {
  try {
    if (!require('../utils/staffRoles').UUID_RE.test(String(req.params.id || ''))) return fail(res, 404, 'Application not found.');
    if (req.body.interview_at && Number.isNaN(new Date(req.body.interview_at).getTime())) return fail(res, 400, 'The interview time is not a date.');
    const patch = { updated_at: new Date().toISOString() };
    if (req.body.stage !== undefined) {
      if (!STAGES.includes(req.body.stage)) return fail(res, 400, 'Unknown stage.');
      patch.stage = req.body.stage;
    }
    if (req.body.notes !== undefined) patch.notes = req.body.notes ? String(req.body.notes).slice(0, 4000) : null;
    if (req.body.interview_at !== undefined) patch.interview_at = req.body.interview_at ? new Date(req.body.interview_at).toISOString() : null;
    if (req.body.interviewer !== undefined) patch.interviewer = req.body.interviewer ? String(req.body.interviewer).slice(0, 120) : null;
    const { data: rows, error } = await supabaseAdmin.from('job_applications').update(patch).eq('id', req.params.id).select('*');
    if (error) return handle(res, error, 'update the application');
    const data = (rows || [])[0];
    if (!data) return fail(res, 404, 'Application not found.');
    if (patch.stage && patch.stage !== 'applied') {
      await supabaseAdmin.from('tasks').update({ status: 'done', completed_at: patch.updated_at, updated_at: patch.updated_at })
        .eq('auto_key', `application:${data.id}`).not('status', 'in', '(done,cancelled)');
    }
    // An interview time puts an "Interview" task on HR's calendar (one per application + time).
    if (patch.interview_at) {
      try {
        const hr = await teamByName('HR');
        await require('./tasksController').createTask({
          title: `Interview: ${data.name} — ${data.career_title || 'application'}${data.interviewer ? ` (with ${data.interviewer})` : ''}`,
          assignee_type: 'team', assignee_id: hr.id, priority: 'high', deadline: patch.interview_at, deadline_has_time: true,
          link_type: 'application', link_id: data.id, link_label: data.name, auto_key: `interview:${data.id}:${patch.interview_at}`,
        }, { type: 'user', id: req.user.id });
      } catch (e) { console.warn('applications: interview task not created:', e.message); }
    }
    return ok(res, { application: data });
  } catch (e) {
    return handle(res, e, 'update the application');
  }
}

module.exports = { apply, applyGeneral, list, update, GENERAL_APPLICATION };
