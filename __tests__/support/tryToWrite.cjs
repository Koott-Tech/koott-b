/**
 * Preloaded with `node -r` before scripts/list-missing-prices.js: the first time that command asks
 * its database client for a table, an insert, a delete and a function call are tried with the same
 * client. With the command's read-only guard in place none of them is sent.
 */
const Module = require('module');
const path = require('path');

const CLIENT = path.join(process.cwd(), 'config', 'supabase.js');
const load = Module._load;
Module._load = function patched(request, parent, ...rest) {
  const loaded = load.call(this, request, parent, ...rest);
  if (!parent || !/supabase$/.test(request) || Module._resolveFilename(request, parent) !== CLIENT || loaded.tried) return loaded;
  loaded.tried = true;
  const db = loaded.supabaseAdmin;
  const from = db.from.bind(db);
  let first = true;
  db.from = (table) => {
    const real = from(table);
    if (!first) return real;
    first = false;
    const tries = [from('packages').insert({ id: 'x' }), from('packages').delete().eq('id', 'x'), db.rpc('do_it')];
    const done = Promise.all(tries).then((all) => all.forEach((t) => console.log(`write tried: ${JSON.stringify(t.error?.message || t.status)}`)));
    process.on('beforeExit', () => done);
    return real;
  };
  return loaded;
};
