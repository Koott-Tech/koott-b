/**
 * Polite GET for the koott.in backup (story 15.2): at most 4 requests at a time (pool), a
 * pause between requests per worker, a generic user agent, and retries with back-off for
 * the transient answers (network errors, 429, 5xx, and Wix's "Checking your request" 403
 * page, which goes away on its own after a pause). GET only; nothing on koott.in changes.
 */
const UA = 'Mozilla/5.0 (compatible; site-migration-check/1.0)';
const CONCURRENCY = 4;
const ATTEMPTS = 5;
const PAUSE_MS = 400;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Wix's bot check: HTTP 403 with a small "Checking Your Request" page. Waiting is enough. */
const isCheckPage = (status, body) => status === 403 && /<title>\s*Checking Your Request/i.test(body || '');

/**
 * GET a URL. `as`: 'text' (default) or 'buffer'. Follows redirects; returns the final URL.
 * @returns {Promise<{status:number, url:string, headers:Headers, body:string|Buffer}>}
 */
async function get(url, { as = 'text', accept = 'text/html', attempts = ATTEMPTS } = {}) {
  let last;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'User-Agent': UA, Accept: accept },
        redirect: 'follow',
        signal: AbortSignal.timeout(45000),
      });
      const body = as === 'buffer' ? Buffer.from(await res.arrayBuffer()) : await res.text();
      const text = as === 'buffer' ? '' : body;
      if (res.status === 429 || res.status >= 500 || isCheckPage(res.status, text)) {
        throw Object.assign(new Error(`HTTP ${res.status}${isCheckPage(res.status, text) ? ' (check page)' : ''}`), { transient: true });
      }
      return { status: res.status, url: res.url, headers: res.headers, body };
    } catch (e) {
      last = e;
      const transient = e.transient || e.name === 'TimeoutError' || e.name === 'AbortError'
        || /fetch failed|ECONN|ETIMEDOUT|socket|terminated/i.test(e.message || '');
      if (!transient || i === attempts) break;
      await sleep(2000 * 2 ** (i - 1));
    }
  }
  throw new Error(`${url}: ${last?.message || last}`);
}

/** Run fn over items, n at a time, with a pause after each item. Results keep input order. */
async function pool(items, fn, { n = CONCURRENCY, pauseMs = PAUSE_MS } = {}) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next; next += 1;
      out[i] = await fn(items[i], i);
      if (pauseMs) await sleep(pauseMs);
    }
  }));
  return out;
}

module.exports = { get, pool, sleep, isCheckPage, UA, CONCURRENCY };
