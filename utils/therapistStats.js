/**
 * The two numbers and the reviews the Koott 2.0 therapist profile shows
 * (tracker K-165 and K-171).
 *
 *   therapy hours   completed sessions × how long each ran
 *   clients helped  how many different people they have seen
 *   reviews         the rating, the words and the tags a client left after a session
 *
 * All of it is read from sessions that already exist — nothing new is written, and a
 * therapist with no completed sessions simply gets zeros and an empty list, which is
 * what the profile needs to hide those blocks.
 *
 * The profile endpoint caches its answer for ten minutes, so these run at most that
 * often per therapist.
 */

const { supabaseAdmin } = require('../config/supabase');

const { bookedMinutes } = require('./sessionMeetDuration');

const minutesOf = (s) => bookedMinutes({ packageType: s.package?.package_type, sessionType: s.session_type, durationMinutes: s.duration_minutes });

/** "Felt heard, Non-judgmental" → ['Felt heard', 'Non-judgmental'] */
const parseTags = (text) => String(text || '')
  .split(/[,\n]/)
  .map((t) => t.trim())
  .filter(Boolean)
  .slice(0, 6);

const firstNameOf = (client) => {
  const name = String(client?.first_name || '').trim();
  if (!name) return 'A client';
  // Reviews are public, so only the first name and an initial are ever shown.
  const last = String(client?.last_name || '').trim();
  return last ? `${name} ${last[0]}.` : name;
};

/**
 * { hours, clients, sessions } for a therapist's completed work.
 * Rounded down to the ten below, the way the design writes them ("1,200+").
 */
async function workDone(psychologistId) {
  const { data, error } = await supabaseAdmin
    .from('sessions')
    .select('client_id, session_type, duration_minutes, package:packages(package_type)')
    .eq('psychologist_id', psychologistId)
    .eq('status', 'completed');
  if (error) throw error;

  const rows = data || [];
  const minutes = rows.reduce((sum, s) => sum + minutesOf(s), 0);
  return {
    sessions: rows.length,
    hours: Math.floor(minutes / 60),
    clients: new Set(rows.map((s) => s.client_id).filter(Boolean)).size,
  };
}

/** The newest reviews a client left on a completed session, with their tags. */
async function reviews(psychologistId, limit = 6) {
  const { data, error } = await supabaseAdmin
    .from('sessions')
    .select('id, rating, feedback, feedback_tags, completion_date, scheduled_date, client:clients(first_name, last_name)')
    .eq('psychologist_id', psychologistId)
    .eq('status', 'completed')
    .not('rating', 'is', null)
    .order('scheduled_date', { ascending: false })
    .limit(limit);
  // Before migration 0034 there is no feedback_tags column; the rest still works.
  if (error && error.code === '42703') return reviewsWithoutTags(psychologistId, limit);
  if (error) throw error;

  return (data || []).map((s) => ({
    id: s.id,
    rating: Number(s.rating) || 0,
    words: String(s.feedback || '').trim(),
    tags: parseTags(s.feedback_tags),
    at: s.completion_date || s.scheduled_date || null,
    by: firstNameOf(s.client),
  }));
}

async function reviewsWithoutTags(psychologistId, limit) {
  const { data } = await supabaseAdmin
    .from('sessions')
    .select('id, rating, feedback, completion_date, scheduled_date, client:clients(first_name, last_name)')
    .eq('psychologist_id', psychologistId)
    .eq('status', 'completed')
    .not('rating', 'is', null)
    .order('scheduled_date', { ascending: false })
    .limit(limit);
  return (data || []).map((s) => ({
    id: s.id,
    rating: Number(s.rating) || 0,
    words: String(s.feedback || '').trim(),
    tags: [],
    at: s.completion_date || s.scheduled_date || null,
    by: firstNameOf(s.client),
  }));
}

/**
 * Everything the profile needs, in one call. Never throws: a profile that cannot count
 * its sessions still has to load, so a failure comes back as zeros.
 */
async function profileStats(psychologistId) {
  try {
    const [done, said] = await Promise.all([workDone(psychologistId), reviews(psychologistId)]);
    const rated = said.filter((r) => r.rating > 0);
    return {
      therapy_hours: done.hours,
      clients_helped: done.clients,
      sessions_done: done.sessions,
      rating_average: rated.length
        ? Math.round((rated.reduce((s, r) => s + r.rating, 0) / rated.length) * 10) / 10
        : null,
      rating_count: rated.length,
      reviews: said.filter((r) => r.words || r.tags.length),
    };
  } catch (e) {
    console.warn('⚠️ Could not read therapist stats:', e.message);
    return {
      therapy_hours: 0, clients_helped: 0, sessions_done: 0,
      rating_average: null, rating_count: 0, reviews: [],
    };
  }
}

module.exports = { profileStats, workDone, reviews, parseTags, minutesOf };
