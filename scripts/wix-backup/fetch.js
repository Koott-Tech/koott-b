/**
 * Polite GET for the koott.in backup (story 15.2): at most 4 requests at a time (pool), a
 * pause between requests per worker, a generic user agent, and retries with back-off for
 * the transient answers (network errors, 429, 5xx, and Wix's "Checking your request" 403
 * page, which goes away on its own after a pause). GET only; nothing on koott.in changes.
 * Only https on koott.in and Wix's picture host is ever asked: a redirect anywhere else is refused.
 */
const UA = 'Mozilla/5.0 (compatible; site-migration-check/1.0)';
const CONCURRENCY = 4;
const ATTEMPTS = 5;
const PAUSE_MS = 400;
const TIMEOUT_MS = 45000;
const PAGE_HOSTS = Object.freeze(['www.koott.in', 'koott.in']);
const IMAGE_HOSTS = Object.freeze(['static.wixstatic.com']);
const MAX_REDIRECTS = 5;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Wix's bot check: HTTP 403 with a small "Checking Your Request" page. Waiting is enough. */
const isCheckPage = (status, body) => status === 403 && /<title>\s*Checking Your Request/i.test(body || '');

/** The wait a refusal asks for (Retry-After in seconds), at most a minute. */
const askedWait = (res) => Math.min(Number(res.headers.get('retry-after')) || 0, 60) * 1000;

/** One request, and its redirects, each address checked before it is asked. */
async function follow(url, accept, hosts) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let at = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (at.protocol !== 'https:' || at.port || !hosts.includes(at.hostname)) {
      throw new Error(`${hop ? 'redirects to' : 'is on'} ${at.origin}, which is not ${hosts.join(' or ')}`);
    }
    const res = await fetch(at.href, { method: 'GET', headers: { 'User-Agent': UA, Accept: accept }, redirect: 'manual', signal });
    const to = [301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location');
    if (!to) return { res, finalUrl: at.href };
    await res.body?.cancel();
    at = new URL(to, at);
  }
  throw new Error(`more than ${MAX_REDIRECTS} redirects`);
}

/**
 * GET a URL. `as`: 'text' (default) or 'buffer'. Follows redirects within `hosts`; returns the
 * final URL.
 * @returns {Promise<{status:number, url:string, headers:Headers, body:string|Buffer}>}
 */
async function get(url, { as = 'text', accept = 'text/html', attempts = ATTEMPTS, hosts = as === 'buffer' ? IMAGE_HOSTS : PAGE_HOSTS } = {}) {
  let last;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const { res, finalUrl } = await follow(url, accept, hosts);
      const body = as === 'buffer' ? Buffer.from(await res.arrayBuffer()) : await res.text();
      const text = as === 'buffer' ? '' : body;
      if (res.status === 429 || res.status >= 500 || isCheckPage(res.status, text)) {
        throw Object.assign(new Error(`HTTP ${res.status}${isCheckPage(res.status, text) ? ' (check page)' : ''}`), { transient: true, waitMs: askedWait(res) });
      }
      return { status: res.status, url: finalUrl, headers: res.headers, body };
    } catch (e) {
      last = e;
      const transient = e.transient || e.name === 'TimeoutError' || e.name === 'AbortError'
        || /fetch failed|ECONN|ETIMEDOUT|socket|terminated/i.test(e.message || '');
      if (!transient || i === attempts) break;
      await sleep(Math.max(2000 * 2 ** (i - 1), e.waitMs || 0));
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

module.exports = { get, pool, sleep, isCheckPage, UA, CONCURRENCY, PAGE_HOSTS };
