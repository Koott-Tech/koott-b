/**
 * `session_minutes` on the sessions a list or a detail answers with: how long each was booked for
 * (utils/sessionMeetDuration.js, bookedMinutes), so no screen works it out for itself.
 *
 * What a row does not carry (its package's type, the length staff typed) is read here, in batches.
 * A read that fails leaves session_minutes null and the list as it is; with { strict: true } it
 * throws, as every read of a finance screen does.
 */
const { supabaseAdmin } = require('../config/supabase');
const { bookedMinutes } = require('./sessionMeetDuration');

const BATCH = 200;

async function readByIds(table, columns, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const parts = [];
  for (let i = 0; i < unique.length; i += BATCH) parts.push(unique.slice(i, i + BATCH));
  const answers = await Promise.all(parts.map((part) => supabaseAdmin.from(table).select(columns).in('id', part)));
  const failed = answers.find((a) => a.error);
  if (failed) throw failed.error;
  return new Map(answers.flatMap((a) => a.data || []).map((row) => [row.id, row]));
}

/** @param {object|object[]} rows  session rows with an id; each gets session_minutes */
async function attachSessionMinutes(rows, { strict = false } = {}) {
  const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
  const isAssessment = (s) => s.session_type === 'assessment' || s.type === 'assessment';
  const sessions = list.filter((s) => !isAssessment(s));
  list.filter(isAssessment).forEach((s) => { s.session_minutes = bookedMinutes(); });
  try {
    const thin = sessions.filter((s) => s.session_type === undefined || s.duration_minutes === undefined || s.package_id === undefined);
    const full = thin.length ? await readByIds('sessions', 'id, session_type, package_id, duration_minutes', thin.map((s) => s.id)) : new Map();
    const facts = sessions.map((s) => ({ row: s, booked: full.get(s.id) || s }));
    const types = await readByIds('packages', 'id, package_type', facts.map(({ booked }) => booked.package_id));
    facts.forEach(({ row, booked }) => {
      row.session_minutes = bookedMinutes({
        packageType: types.get(booked.package_id)?.package_type, sessionType: booked.session_type, durationMinutes: booked.duration_minutes,
      });
    });
  } catch (error) {
    if (strict) throw error;
    console.warn('[session_minutes] not read:', error?.code || error?.message || error);
    sessions.forEach((s) => { s.session_minutes = null; });
  }
  return rows;
}

module.exports = { attachSessionMinutes };
