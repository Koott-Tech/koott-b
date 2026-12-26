/**
 * A tiny stand-in for the site, for releaseProof.js: it runs in koott-b's image and answers what a
 * release looks at, from koott-b's own lists. SITE_IS=broken: it ends at once.
 */
const http = require('http');

if (process.env.SITE_IS === 'broken') { console.error('made to fail'); process.exit(1); }
const list = async (path, key) => { const r = await fetch(`${process.env.API_INTERNAL_URL}${path}`); const b = await r.json(); return (b.data?.[key] || b[key] || b.data || []).map((x) => x.slug); };
let home = '';
let blog = '';
const draw = async () => {
  try {
    home = (await list('/public/psychologists', 'psychologists')).map((s) => `<a href="/service-page/${s}">`).join('');
    blog = (await list('/blogs?limit=50', 'blogs')).map((s) => `<a href="/post/${s}">`).join('');
  } catch (e) { console.error(`the lists were not read: ${e.message}`); }
};
draw();
http.createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/health') return res.end(JSON.stringify({ status: 'ok', commit: process.env.GIT_COMMIT.slice(0, 7) }));
  if (path === '/api/revalidate') {
    const ok = req.headers['x-revalidate-secret'] === process.env.REVALIDATE_SECRET;
    if (ok) await draw();
    return res.writeHead(ok ? 200 : 401).end('{}');
  }
  if (path === '/blog') return res.end(blog);
  // As koott-f's, while search engines may not list the site.
  if (path === '/sitemap.xml') return res.end('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>');
  return res.end(home);
}).listen(3000, '0.0.0.0');
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
