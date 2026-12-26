/**
 * What is waiting in the old database's slot, transaction by transaction: tables and row ids only
 * (story 2.1). It looks without taking: nothing is used up, and the copy loses nothing.
 *
 *   transactionAt(old, lsn)   the transaction Postgres names in "finished at <lsn>"
 *
 * Postgres sends it in the form of its own copy, pgoutput version 1
 * (https://www.postgresql.org/docs/17/protocol-logicalrep-message-formats.html). A row's values are
 * read here to find which row a clash is about (clash.js) and are never printed or kept.
 */
const { NAME, BACK, Say, pause, keyColumn } = require('./sides');

const lsnText = (n) => `${(n >> 32n).toString(16).toUpperCase()}/${(n & 0xffffffffn).toString(16).toUpperCase()}`;
const lsnNumber = (text) => { const [a, b] = String(text).split('/'); return (BigInt(`0x${a}`) << 32n) + BigInt(`0x${b}`); };

/** One message: { what, … }. `relations` remembers the tables named so far. */
function readMessage(data, relations) {
  let at = 1;
  const int8 = () => { at += 1; return data.readUInt8(at - 1); };
  const int16 = () => { at += 2; return data.readUInt16BE(at - 2); };
  const int32 = () => { at += 4; return data.readUInt32BE(at - 4); };
  const int64 = () => { at += 8; return data.readBigUInt64BE(at - 8); };
  const word = () => { const end = data.indexOf(0, at); const s = data.toString('utf8', at, end); at = end + 1; return s; };
  /** { column: text | null }; a value Postgres left out because it did not change is not there. */
  const tuple = (relation) => {
    const row = {};
    const n = int16();
    for (let i = 0; i < n; i += 1) {
      const kind = String.fromCharCode(int8());
      if (kind === 'n') row[relation.columns[i]] = null;
      else if (kind !== 'u') { const size = int32(); row[relation.columns[i]] = data.toString('utf8', at, at + size); at += size; }
    }
    return row;
  };
  const what = String.fromCharCode(data[0]);
  if (what === 'B') return { what, lsn: lsnText(int64()), at: Date.UTC(2000, 0, 1) + Number(int64()) / 1000 };
  if (what === 'C') { int8(); int64(); return { what, end: lsnText(int64()) }; }
  if (what === 'R') {
    const id = int32();
    const schema = word();
    const table = word();
    int8();
    const key = [];
    const columns = Array.from({ length: int16() }, () => { const isKey = int8() & 1; const name = word(); at += 8; if (isKey) key.push(name); return name; });
    relations.set(id, { table: schema === 'public' ? table : `${schema}.${table}`, columns, key });
    return { what };
  }
  if (['I', 'U', 'D'].includes(what)) {
    const relation = relations.get(int32());
    let kind = String.fromCharCode(int8());
    let row = tuple(relation);
    let before = null;
    if (what === 'U' && kind !== 'N') { before = row; kind = String.fromCharCode(int8()); row = tuple(relation); }
    // The return feed sends a user's role with the id (backRules.js): the row is known by the id alone.
    const parts = relation.key.includes(keyColumn(relation.table)) ? [keyColumn(relation.table)] : relation.key;
    const idOf = (r) => parts.map((k) => r[k]).join(' ');
    return { what, table: relation.table, id: idOf(row), row, columns: relation.columns, ...(before ? { before } : {}), ...(before && idOf(before) !== idOf(row) ? { was: idOf(before) } : {}) };
  }
  if (what === 'T') {
    const n = int32();
    int8();
    return { what, tables: Array.from({ length: n }, () => relations.get(int32()).table) };
  }
  if (what === 'M') { const inside = int8() & 1; int64(); return { what, inside: Boolean(inside), prefix: word() }; }
  return { what };
}

const DOES = { I: 'added', U: 'changed', D: 'deleted', T: 'emptied' };

/**
 * Messages → [{ lsn, end, at, changes: [{ does, table, id, row, columns }] }], one for each transaction.
 * `lsn` is where its commit begins, by which Postgres names it ("finished at"); `end` is where the commit
 * ends, which the new side notes when it has applied it. A row whose id changed also counts as a deleted one:
 * that change has `moved`, and the other `was`. `together`: the tables emptied in the same go. `byFeed`: the
 * return feed's own sender wrote it, which says so in each of its transactions (sender.js).
 */
function readTransactions(messages) {
  const relations = new Map();
  const out = [];
  for (const data of messages) {
    const m = readMessage(data, relations);
    if (m.what === 'B') out.push({ lsn: m.lsn, at: m.at, changes: [] });
    else if (m.what === 'T') m.tables.forEach((table) => out.at(-1).changes.push({ does: DOES.T, table, id: '*', row: {}, columns: [], together: m.tables }));
    else if (m.what === 'C') out.at(-1).end = m.end;
    else if (m.what === 'M') { if (m.inside && m.prefix === BACK) out.at(-1).byFeed = true; }
    else if (DOES[m.what]) {
      if (m.was) out.at(-1).changes.push({ does: DOES.D, table: m.table, id: m.was, row: {}, columns: m.columns, moved: true });
      out.at(-1).changes.push({ does: DOES[m.what], table: m.table, id: m.id, row: m.row, columns: m.columns, ...(m.was ? { was: m.was } : {}) });
    }
  }
  return out;
}

/**
 * The waiting transaction that ends at `lsn`, or null when it is no longer waiting. While the copy
 * tries again every few seconds the slot is in use for a moment, so this tries again too.
 */
async function transactionAt(old, lsn, more) {
  // "finished at" is where the commit begins, so one further has the commit in it.
  return (await waitingUpTo(old, lsnText(lsnNumber(lsn) + 1n), more)).find((t) => t.lsn === lsnText(lsnNumber(lsn))) || null;
}

/**
 * Every transaction the slot still holds, up to an LSN or, with null, all of them; with `most: 1` only the first.
 * Takes none away. Only what was written there by itself: a row the other direction brought (origin) is not
 * sent, so it does not wait; nor does what the return feed's sender wrote, but `byFeed: true` gives that too.
 * `name`: the slot and its publication, which have one name.
 */
async function waitingUpTo(old, upTo, { tries = 60, waitMs = 250, most = null, name = NAME, byFeed = false } = {}) {
  for (let i = 1; ; i += 1) {
    try {
      const { rows } = await old.query(`select data from pg_logical_slot_peek_binary_changes('${name}', $1, $2, 'proto_version', '1', 'publication_names', '${name}', 'origin', 'none', 'messages', 'true')`, [upTo, most]);
      const all = readTransactions(rows.map((r) => r.data));
      const kept = byFeed ? all : all.filter((t) => !t.byFeed);
      if (most === null || kept.length || !all.length) return kept;
      most = most < 10000 ? most * 100 : null; // only the feed's own so far: further on
    } catch (err) {
      if (err.code !== '55006') throw err; // 55006: the slot is in use
      if (i >= tries) throw new Say('the slot is in use all the time, so what waits in it could not be read. Stop the copy first: copy.js stop');
      await pause(waitMs);
    }
  }
}

module.exports = { transactionAt, waitingUpTo, readMessage, readTransactions, lsnText, lsnNumber };
