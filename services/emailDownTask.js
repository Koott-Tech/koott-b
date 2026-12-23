/**
 * "Email is not going out": one open task for Operations while the mail server cannot be verified or
 * reached, however many emails fail (story 5.9, criterion 8). It lists the kind and the record of each
 * one, which is what staff use to send it again. It is written to the database, and is never told by
 * email. `own`: the work it belongs to sends it again by itself (true, or a text that says until when).
 *
 *   report({ kind, id, own, mayHaveLeft, server, why })   never throws and never waits
 *   settled()                                             when all that was reported is written (tests)
 *
 * The API and the worker may both report. `tasks.auto_key` is unique, so only one of them makes the
 * task; lines are added only to the task as it was read (`updated_at`), else it is read again.
 */
const logger = require('../utils/logger');

const KEY = 'email_down:';
const OPEN = (t) => !['done', 'cancelled'].includes(t.status);
const TRIES = 5;
const AGAIN_MS = 60 * 1000;
const MAX_WAITING = 5000;
const FIRST_LINES = 40; // a new task holds 10,000 characters; the other lines are added to it

const waiting = new Map(); // line → its report
let writing = null;
let timer = null;

const lineOf = ({ kind, id, own, mayHaveLeft }) => `- ${kind}, ${id ? `record ${id}` : 'no record'}${
  mayHaveLeft ? ' (it may have arrived: ask before you send it again)' : own ? ` (goes out by itself once this is fixed${own === true ? '' : `, ${own}`})` : ''}`;

const textOf = ({ server, why }, lines) => [
  `koott-b cannot send email: the mail server ${server} was tried, and ${why}. Ask whoever looks after koott-b to check its log for "email.".`,
  '',
  'Once it works again, send these again, except where a line says otherwise:',
  ...lines,
].join('\n');

async function write() {
  const { supabaseAdmin } = require('../config/supabase');
  const { createTask } = require('../controllers/tasksController');
  const { teamByName } = require('../utils/people');
  for (let n = 0; n < TRIES && waiting.size; n += 1) {
    const batch = [...waiting];
    const { data, error } = await supabaseAdmin.from('tasks').select('id, status, details, auto_key, updated_at').like('auto_key', `${KEY}%`);
    if (error) throw error;
    const open = (data || []).find(OPEN);
    let written;
    if (open) {
      const there = new Set(String(open.details || '').split('\n'));
      const lines = batch.map(([line]) => line).filter((line) => !there.has(line));
      if (lines.length) {
        const { data: changed, error: refused } = await supabaseAdmin.from('tasks')
          .update({ details: [open.details, ...lines].filter(Boolean).join('\n'), updated_at: new Date().toISOString() })
          .eq('id', open.id).eq('updated_at', open.updated_at).select('id');
        if (refused) throw refused;
        written = changed && changed.length > 0;
      } else written = true;
    } else {
      const first = batch.slice(0, FIRST_LINES);
      const last = Math.max(0, ...(data || []).map((t) => Number(String(t.auto_key).slice(KEY.length)) || 0));
      written = await createTask({
        title: 'Email is not going out',
        details: textOf(first[0][1], first.map(([line]) => line)),
        assignee_type: 'team',
        assignee_id: (await teamByName('Operations')).id,
        priority: 'urgent',
        deadline: new Date(Date.now() + 24 * 3600e3).toISOString(),
        auto_key: `${KEY}${last + 1}`,
      }, { type: 'system' }, { email: false });
      if (written) batch.length = first.length;
    }
    if (written) batch.forEach(([line]) => waiting.delete(line));
  }
}

function start() {
  clearTimeout(timer);
  writing = writing || write()
    .catch((err) => logger.error({ event: 'email-down.task-not-written', code: err && err.code, waiting: waiting.size }, 'The staff task about email could not be written; it is tried again'))
    .finally(() => {
      writing = null;
      if (!waiting.size) return;
      timer = setTimeout(start, AGAIN_MS);
      timer.unref();
    });
}

function report(failure) {
  if (waiting.size < MAX_WAITING) waiting.set(lineOf(failure), failure);
  // After the caller's own work, so that a failed email never holds up an answer.
  setImmediate(start);
}

async function settled() {
  await new Promise((r) => { setImmediate(r); });
  while (writing) await writing;
}

module.exports = { report, settled };
