/**
 * A therapist's own public profile (the user's decision of 2 January 2027; database: 0098_profile_changes.sql).
 *
 *   LIVE       videos and articles: saved and shown at once
 *   REVIEWED   the rest, and everything on their card: kept in profile_changes until HR or Admin approves
 * Every other field (prices, login, contact, clinic, ways to meet, concern lines, Google search texts) is staff's: refused here.
 *
 *   own(id)                 → { profile, changes, tags } for their page, or { refused }
 *   save(therapist, body)   → { waiting, sent } or { refused }
 *   list({ status, paging }), decide(ids, user, approve, note)   for HR and Admin
 */
const { supabaseAdmin } = require('../config/supabase');
const { checkProfile } = require('./therapistProfileInput');
const { voiceIntroUrlInput } = require('./voiceIntro');
const { isMissingTable, namesFor, key } = require('./people');
const { pagedRows } = require('./listPaging');
const { UUID_RE } = require('./staffRoles');

const LIVE = Object.freeze(['profile_videos', 'profile_media']);
const REVIEWED = Object.freeze([
  'first_name', 'last_name', 'designation', 'experience_years', 'cover_image_url', 'voice_intro_url', 'intro_video_url', 'intro_video_thumb',
  'card_intro', 'description', 'languages', 'concerns', 'card_tags', 'therapy_kinds', 'therapy_methods', 'approaches',
  'registration_number', 'ug_college', 'pg_college', 'mphil_college', 'phd_college',
  ...[1, 2, 3].flatMap((n) => [`faq_question_${n}`, `faq_answer_${n}`]),
]);
const MAX_NOTE = 500;
const MAX_DECIDED = 50;

const NO_UPDATE = { status: 503, message: 'Profiles can’t be changed here yet, because an update of the database is missing. Nothing was saved. Please tell the technical team.', code: 'DATABASE_UPDATE_NEEDED' };
const NOT_SAVED = { status: 500, message: 'This could not be saved. Please reload the page and look.', code: 'NOT_SAVED' };
const REASONS = {
  decided: { status: 409, message: 'One of these was already decided, or the therapist sent a newer one. Please reload the page.', code: 'CHANGE_DECIDED' },
  changed: { status: 409, message: 'The profile was changed since this was sent, so nothing was approved. Please refuse it, or make the change yourself in Edit profile.', code: 'PROFILE_CHANGED' },
};
const wrong = (field, message) => ({ refused: { status: 400, message, code: { code: 'INVALID_THERAPIST_FIELD', field } } });

const missing = (error) => ['PGRST202', '42883'].includes(error?.code) || isMissingTable(error);
function failed(error, what) {
  console.error(`❌ [PROFILE] ${what}:`, missing(error) ? 'the database lacks migration 0098_profile_changes' : error.code || 'no answer');
  return { refused: missing(error) ? NO_UPDATE : NOT_SAVED };
}

const line = (label, max, needed) => (v) => {
  if (v !== null && typeof v !== 'string') return { error: `${label} must be text.` };
  const value = String(v || '').trim();
  if (needed && !value) return { error: `${label} can’t be empty.` };
  return value.length > max ? { error: `${label} can be up to ${max} characters.` } : { value: value || null };
};
const years = (v) => {
  if (v === null || v === '') return { value: null };
  return /^\d{1,2}$/.test(String(v)) ? { value: Number(v) } : { error: 'Experience must be a whole number of years.' };
};
const OWN_CHECKS = {
  first_name: line('The first name', 50, true), last_name: line('The last name', 50), designation: line('The job title', 100, true),
  experience_years: years, card_intro: line('The short intro', 220), description: line('The About text', 10000),
  voice_intro_url: voiceIntroUrlInput,
};

function readBody(body) {
  const sent = Object.keys(body || {});
  const staffs = sent.find((f) => !LIVE.includes(f) && !REVIEWED.includes(f));
  if (staffs) return wrong(staffs, 'You can’t change this yourself. Please ask HR.');
  if (!sent.length) return wrong(null, 'Nothing was changed.');
  const { values, error, field } = checkProfile(body);
  if (error) return wrong(field, error);
  delete values.profile_picture_url; // follows the photo when that is approved
  for (const [name, check] of Object.entries(OWN_CHECKS)) {
    if (body[name] === undefined) continue;
    const checked = check(body[name]);
    if (checked.error) return wrong(name, checked.error);
    values[name] = checked.value;
  }
  const pick = (names) => Object.fromEntries(names.filter((n) => n in values).map((n) => [n, values[n]]));
  return { live: pick(LIVE), wanted: pick(REVIEWED) };
}

async function save(therapistId, body) {
  const read = readBody(body);
  if (read.refused) return read;
  if ('description' in read.wanted) {
    // The old therapist page can read a price in it: only Admin's to change.
    const { data, error } = await supabaseAdmin.from('psychologists').select('description, individual_session_price').eq('id', therapistId).single();
    if (error) return failed(error, 'Own profile not read');
    const refused = require('./priceSuggestions').refusedAtOnce({ description: read.wanted.description ?? '' }, data);
    if (refused) return { refused };
  }
  const { data, error } = await supabaseAdmin.rpc('save_own_profile', { p_therapist: therapistId, p_live: read.live, p_wanted: read.wanted });
  if (error) return failed(error, 'Own profile not saved');
  if (!data?.saved) return { refused: NOT_SAVED };
  return { waiting: data.waiting, sent: Object.keys(read.wanted).length, live: Object.keys(read.live).length };
}

async function own(therapistId) {
  const [profile, changes, { tags }] = await Promise.all([
    supabaseAdmin.from('psychologists').select([...LIVE, ...REVIEWED, 'slug', 'shown_on_site'].join(', ')).eq('id', therapistId).single(),
    supabaseAdmin.from('profile_changes').select('id, field, old_value, new_value, status, suggested_at, decided_at, note')
      .eq('psychologist_id', therapistId).in('status', ['open', 'approved', 'refused']).order('suggested_at', { ascending: false }).order('id').limit(60),
    require('../controllers/tagOptionsController').readTags({ kinds: ['language', 'method', 'expertise'] }),
  ]);
  if (profile.error || changes.error) return failed(profile.error || changes.error, 'Own profile not read');
  return { profile: profile.data, changes: changes.data, tags };
}

const plain = (v) => (v === undefined || v === '' || (Array.isArray(v) && !v.length) ? null : v);

async function list({ status, paging }) {
  const { data, error, count } = await pagedRows((options) => {
    const query = supabaseAdmin.from('profile_changes').select('*', options);
    return (status === 'open' ? query.eq('status', 'open') : query.in('status', ['approved', 'refused']))
      .order('suggested_at', { ascending: false }).order('id');
  }, paging);
  if (error) return failed(error, 'Profile changes not read');
  const ids = [...new Set(data.map((r) => r.psychologist_id))];
  const now = ids.length ? await supabaseAdmin.from('psychologists').select(['id', ...REVIEWED].join(', ')).in('id', ids) : { data: [] };
  if (now.error) return failed(now.error, 'Profiles not read');
  const stored = new Map(now.data.map((t) => [t.id, t]));
  const names = await namesFor([...ids.map((id) => ({ type: 'psychologist', id })), ...data.filter((r) => r.decided_by).map((r) => ({ type: 'user', id: r.decided_by }))]);
  return {
    total: count,
    changes: data.map((r) => ({
      id: r.id, field: r.field, status: r.status, old_value: r.old_value, new_value: r.new_value,
      outdated: r.status === 'open' && JSON.stringify(plain(stored.get(r.psychologist_id)?.[r.field])) !== JSON.stringify(plain(r.old_value)),
      therapist: { id: r.psychologist_id, name: names[key('psychologist', r.psychologist_id)]?.name || null },
      suggested_at: r.suggested_at, decided_at: r.decided_at, note: r.note,
      decided_by: r.decided_by ? { id: r.decided_by, name: names[key('user', r.decided_by)]?.name || null } : null,
    })),
  };
}

async function decide(ids, user, approve, note) {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_DECIDED || !ids.every((id) => UUID_RE.test(String(id)))) return { refused: REASONS.decided };
  const why = typeof note === 'string' ? note.trim() : '';
  if (why.length > MAX_NOTE) return { refused: { status: 400, message: `The reason can be up to ${MAX_NOTE} characters.`, code: 'NOTE_TOO_LONG' } };
  const { data, error } = await supabaseAdmin.rpc('decide_profile_changes', { p_ids: ids, p_approve: approve, p_by: user.id, p_note: why || null });
  if (error) return failed(error, 'Profile change not decided');
  return data?.done ? {} : { refused: REASONS[data?.reason] || NOT_SAVED };
}

module.exports = { LIVE, REVIEWED, own, save, list, decide };
