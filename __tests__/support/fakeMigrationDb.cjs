/**
 * A fake `pg` Client for scripts/migrate.js (story 13.4c): one in-memory database with a
 * ledger table, transactions (begin / commit / rollback) and a log of every statement run,
 * marked with whether it ran inside a transaction. SQL containing FAIL_HERE throws, as a
 * broken migration would. `answers` maps a replaced-by condition's SQL to its rows. `lockBusy`:
 * how many asks for the runner's lock find it taken. `held`: how many times a file with HELD_HERE
 * meets a table other work holds, answered with `heldCode`. `invalid`: half-built indexes; a
 * statement named in `breaks` adds one; `building`: another session is building them. `oldLedger`:
 * the ledger is there without its last column; `emptyLedger`: whole, with no rows. `dropAt`: the connection drops at the first
 * statement this matches; like pg's own Client it then emits `error`, which throws when nobody
 * listens, and fails every later query.
 */
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

function createFakeDb({ tables = 0, ledger = [], answers = {}, closed = [], lockBusy = 0, held = 0, heldCode = '55P03', invalid = [], building = false, breaks = {}, oldLedger = false, emptyLedger = false, dropAt = null } = {}) {
  const db = {
    ledgerExists: ledger.length > 0 || oldLedger || emptyLedger,
    ledgerWhole: !oldLedger,
    ledgerMade: [], // { inTx }: each time the ledger table was made or changed
    ledger: ledger.map((r) => ({ applied_at: new Date('2026-12-01T00:00:00Z'), baseline: false, ...r })),
    tables,
    executed: [], // { sql, inTx }
    connections: 0,
    clients: [],
  };

  class FakeClient extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.tx = null;
      db.clients.push(this);
    }

    async connect() { db.connections += 1; }

    async end() { this.ended = true; }

    async query(sql, params = []) {
      const text = String(sql).trim();
      if (this.gone) throw new Error('Client has encountered a connection error and is not queryable');
      if (dropAt && dropAt.test(text)) {
        this.gone = true;
        this.emit('error', new Error('Connection terminated unexpectedly'));
        throw new Error('Connection terminated unexpectedly');
      }
      if (/pg_try_advisory_lock/.test(text)) {
        db.lockAsks = (db.lockAsks || 0) + 1;
        const locked = lockBusy <= 0;
        lockBusy -= 1;
        return { rows: [{ locked }] };
      }
      if (/pg_advisory_unlock/.test(text)) { db.unlocks = (db.unlocks || 0) + 1; return { rows: [{}] }; }
      if (/pg_advisory/.test(text)) throw new Error('the runner waited for its lock inside a query');
      if (/not i\.indisvalid/.test(text)) return { rows: invalid.map((name) => ({ index: name, table: 'public.a', building })) };
      // The runner's own word to PostgREST, apart from the files' statements.
      if (text === "notify pgrst, 'reload schema'") { db.told = [...(db.told || []), { inTx: this.tx !== null }]; return { rows: [] }; }
      if (/^set local lock_timeout/.test(text)) { db.lockTimeouts = [...(db.lockTimeouts || []), { sql: text, inTx: this.tx !== null }]; return { rows: [] }; }
      if (/create table if not exists public\.schema_migrations/.test(text)) {
        db.ledgerMade.push({ inTx: this.tx !== null });
        db.ledgerExists = true;
        db.ledgerWhole = true;
        return { rows: [] };
      }
      if (/to_regclass\('production_upgrade\.state'\)/.test(text)) return { rows: [{ yes: Boolean(db.upgraded) }] };
      if (/to_regclass\('public\.schema_migrations'\)/.test(text)) return { rows: [{ there: db.ledgerExists, whole: db.ledgerExists && db.ledgerWhole }] };
      if (/^select file_name, checksum/.test(text)) {
        if (!db.ledgerExists) throw new Error('relation "public.schema_migrations" does not exist');
        if (!db.ledgerWhole && !/null::text as replaced_by/.test(text)) throw new Error('column "replaced_by" does not exist');
        return { rows: [...db.ledger].sort((a, b) => (a.file_name < b.file_name ? -1 : 1)).map((r) => ({ ...r })) };
      }
      // Tables service_role cannot see into (no BYPASSRLS, no policy): `closed`.
      if (/from pg_policy/.test(text)) return { rows: closed.map((name) => ({ name })) };
      if (/^drop policy if exists service_role_all/.test(text)) return { rows: [] };
      if (/^create policy service_role_all/.test(text)) {
        db.policies = [...(db.policies || []), text];
        closed = closed.filter((name) => !text.includes(`public."${name}"`));
        return { rows: [] };
      }
      if (text in answers) return { rows: answers[text] };
      if (/information_schema\.tables/.test(text)) return { rows: [{ n: db.tables }] };
      if (text === 'begin') { this.tx = []; return { rows: [] }; }
      if (text === 'commit') { db.ledger.push(...this.tx); this.tx = null; return { rows: [] }; }
      if (text === 'rollback') { this.tx = null; return { rows: [] }; }
      if (/^insert into public\.schema_migrations/.test(text)) {
        const row = {
          file_name: params[0],
          checksum: params[1],
          applied_at: new Date('2026-12-11T00:00:00Z'),
          baseline: /baseline/.test(text),
          replaced_by: /replaced_by/.test(text) ? params[2] : null,
        };
        if ([...db.ledger, ...(this.tx || [])].some((r) => r.file_name === row.file_name)) {
          throw new Error('duplicate key value violates unique constraint "schema_migrations_pkey"');
        }
        if (this.tx) this.tx.push(row); else db.ledger.push(row);
        return { rows: [] };
      }
      db.executed.push({ sql: text, inTx: this.tx !== null });
      if (/HELD_HERE/.test(text) && held > 0) {
        held -= 1;
        throw Object.assign(new Error(heldCode === '40P01' ? 'deadlock detected' : 'canceling statement due to lock timeout'), { code: heldCode });
      }
      Object.keys(breaks).filter((part) => text.includes(part)).forEach((part) => { invalid = [...invalid, breaks[part]]; });
      if (/FAIL_HERE/.test(text)) throw new Error('syntax error at or near "FAIL_HERE"');
      return { rows: [] };
    }
  }

  return { db, Client: FakeClient };
}

/** A temporary migrations folder holding { name: sql } files. */
function tempMigrations(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-migrations-'));
  Object.entries(files).forEach(([name, sql]) => fs.writeFileSync(path.join(dir, name), sql));
  return dir;
}

module.exports = { createFakeDb, tempMigrations };
