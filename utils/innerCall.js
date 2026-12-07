/**
 * Run an Express handler in-process and catch the JSON it answers with, instead of sending
 * it. The CSV export (utils/csvExport.js) pages through a list handler this way, and the
 * session revert (controllers/sessionRevertController.js) reuses the session edit.
 *
 * The inner request inherits everything from the outer one (user, params, headers…) except
 * the keys given in `overrides` (query, body, params, or any flag the handler reads).
 *
 * Resolves to { status, body } once the handler answers. A handler that returns without
 * answering, or calls next(err), resolves to status 500.
 */
function innerCall(handler, req, overrides = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (status, body) => { if (!settled) { settled = true; resolve({ status, body }); } };

    const innerReq = Object.create(req);
    Object.entries(overrides).forEach(([k, v]) => {
      Object.defineProperty(innerReq, k, { value: v, writable: true, enumerable: true, configurable: true });
    });

    const res = {
      statusCode: 200,
      locals: {},
      headersSent: false,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      setHeader() { return this; },
      header() { return this; },
      getHeader() { return undefined; },
      on() { return this; },
      json(body) { done(this.statusCode, body); return this; },
      send(body) { done(this.statusCode, body); return this; },
      end(body) { done(this.statusCode, body); return this; },
    };

    Promise.resolve()
      .then(() => handler(innerReq, res, (err) => done(500, { success: false, message: err ? 'Request failed' : 'No response' })))
      .then(() => done(500, { success: false, message: 'No response' }))
      .catch(() => done(500, { success: false, message: 'Request failed' }));
  });
}

module.exports = { innerCall };
