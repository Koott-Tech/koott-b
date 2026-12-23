/**
 * Every route of a running Express app, in the order they are tried (story 5.9, criteria 5 and 6).
 *
 *   watchRoutes(jestRequire)  before the app is loaded: remember the file and line of each route
 *   routesOf(app)             [{ method, path, chain, at }]: `chain` holds each middleware and handler
 *                             a request to it passes, the routers' own ones included, as functions;
 *                             `at` is 'routes/x.js:12'
 */
const path = require('path');
const { METHODS } = require('http');

const ROOT = path.join(__dirname, '..', '..');

/** The first line of koott-b's own code in a stack. */
function ownLine(stack) {
  const own = stack.split('\n').slice(1)
    .map((l) => /\(?([^()\s]+):(\d+):\d+\)?$/.exec(l.trim()))
    .find((m) => m && !m[1].includes('node_modules') && !m[1].endsWith('routeList.cjs') && !m[1].startsWith('node:'));
  return own ? `${path.relative(ROOT, own[1])}:${own[2]}` : 'unknown';
}

function watchRoutes(jestRequire) {
  const Route = jestRequire('router').Route;
  [...METHODS.map((m) => m.toLowerCase()), 'all'].filter((m) => Route.prototype[m]).forEach((m) => {
    const real = Route.prototype[m];
    Route.prototype[m] = function watched(...handlers) {
      this.koottAt = this.koottAt || ownLine(new Error('here').stack);
      return real.apply(this, handlers);
    };
  });
}

function routesOf(app) {
  const out = [];
  const join = (base, own) => `${base}/${own === undefined || own === '/' ? '' : own}`.replace(/\/{2,}/g, '/').replace(/(?<=.)\/$/, '');
  const each = (raw) => (Array.isArray(raw) ? raw : [raw]).map(String);
  // Whether a middleware mounted at `at` runs for a request to `route`.
  const covers = (at, route) => at === '/' || route === at || route.startsWith(`${at}/`);
  const walk = (stack, base, before) => {
    const seen = [...before];
    stack.forEach((layer) => each(layer.rawPath).forEach((raw) => {
      const full = join(base, raw);
      if (layer.route) {
        const byMethod = new Map();
        layer.route.stack.forEach((one) => {
          const method = (one.method || 'all').toUpperCase();
          byMethod.set(method, [...(byMethod.get(method) || []), one.handle]);
        });
        byMethod.forEach((handlers, method) => out.push({
          method, path: full, at: layer.route.koottAt, chain: [...seen.filter((m) => covers(m.at, full)).map((m) => m.fn), ...handlers],
        }));
      } else if (layer.handle.stack) walk(layer.handle.stack, full, seen);
      else seen.push({ at: full, fn: layer.handle });
    }));
  };
  walk(app.router.stack, '/', []);
  return out;
}

module.exports = { watchRoutes, routesOf };
