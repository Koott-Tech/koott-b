/**
 * The functions of 0076_session_work.sql, and claim_next_session of 0085, over in-memory tables, for both
 * test databases. They follow the SQL; the SQL itself is proved on Postgres
 * (deploy/local-aws/sessionWorkProof.js, sessionWorkPaths.js).
 */
const crypto = require('crypto');

const clone = (v) => JSON.parse(JSON.stringify(v));

/** `claim`: claim_therapist_time as 0063 has it; `next`: claim_next_session as 0079 has it. */
function sessionWork({ table, claim, next }) {
  const open = (session) => table('session_work').filter((w) => w.session_id === session && !w.finished_at);
  const until = (seconds) => new Date(Date.now() + seconds * 1000).toISOString();
  const withLine = (fn) => (a) => {
    const out = fn(a);
    if (!a.p_work || !out.ok) return out;
    const { kind, turn, details } = a.p_work;
    const name = [kind, out.row.id, turn].filter((v) => v != null).join(':');
    if (!table('session_work').some((w) => w.name === name)) {
      table('session_work').push({
        id: crypto.randomUUID(), session_id: out.row.id, kind, name, details: clone(details || {}), steps: {}, tries: 0, work_by: null, work_until: null,
        tried_at: null, created_at: new Date().toISOString(), finished_at: null, ended: null,
      });
    }
    return out;
  };
  return {
    claim_therapist_time: withLine(claim),
    ...(next && { claim_next_session: withLine(next) }),
    take_session_work: (a) => {
      const lines = open(a.p_session);
      if (lines.some((w) => w.work_by && w.work_by !== a.p_worker && Date.parse(w.work_until) > Date.now())) return { ok: false, reason: 'busy' };
      lines.forEach((w) => Object.assign(w, { work_by: a.p_worker, work_until: until(a.p_seconds), tried_at: new Date().toISOString(), tries: w.tries + 1 }));
      if (lines.length) return { ok: true, work: clone(lines) };
      return { ok: false, reason: table('session_work').some((w) => w.session_id === a.p_session) ? 'finished' : 'none' };
    },
    keep_session_work: (a) => {
      const mine = open(a.p_session).filter((w) => w.work_by === a.p_worker);
      mine.forEach((w) => { w.work_until = until(a.p_seconds); });
      return mine.length > 0;
    },
    session_work_step: (a) => {
      const line = table('session_work').find((w) => w.id === a.p_id && !w.finished_at && w.work_by === a.p_worker);
      if (!line || (line.steps[a.p_step] ?? null) !== a.p_from) return false;
      line.steps = { ...line.steps, [a.p_step]: a.p_to };
      line.work_until = until(a.p_seconds);
      return true;
    },
  };
}

module.exports = { sessionWork };
