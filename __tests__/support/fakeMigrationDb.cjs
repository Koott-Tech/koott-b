/**
 * A fake `pg` Client for scripts/migrate.js (story 13.4c): one in-memory database with a
 * ledger table, transactions (begin / commit / rollback) and a log of every statement run,
 * marked with whether it ran inside a transaction. SQL containing FAIL_HERE throws, as a
 * broken migration would. `answers` maps a replaced-by condition's SQL to its rows.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function createFakeDb({ tables = 0, ledger = [], answers = {}, closed = [] } = {}) {
  const db = {
    ledgerExists: ledger.length > 0,
    ledger: ledger.map((r) => ({ applied_at: new Date('2026-12-01T00:00:00Z'), baseline: false, ...r })),
    tables,
    executed: [], // { sql, inTx }
    connections: 0,
    clients: [],
  };

  class FakeClient {
    constructor(opts) {
      this.opts = opts;
      this.tx = null;
      db.clients.push(this);
    }

    async connect() { db.connections += 1; }

    async end() { this.ended = true; }

    async query(sql, params = []) {
      const text = String(sql).trim();
      if (/pg_advisory_(un)?lock/.test(text)) return { rows: [{}] };
      if (/create table if not exists public\.schema_migrations/.test(text)) {
        db.ledgerExists = true;
        return { rows: [] };
      }
      if (/^select file_name, checksum/.test(text)) {
        return { rows: [...db.ledger].sort((a, b) => (a.file_name < b.file_name ? -1 : 1)).map((r) => ({ ...r })) };
      }
      // Tables service_role cannot see into (no BYPASSRLS, no policy): `closed`.
      if (/polname = 'service_role_all'/.test(text)) return { rows: closed.map((name) => ({ name })) };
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
