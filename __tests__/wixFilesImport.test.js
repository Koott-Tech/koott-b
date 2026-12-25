/**
 * Parallel AWS story 8.3, criterion 1: every Wix file has a copy of our own, once, with its size and
 * fingerprint in the list that both repos read; and criterion 4 for the files: only the named target.
 * Made-up files from a stand-in for Wix on this machine; nothing is asked of Wix.
 */
jest.mock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
jest.mock('../config/supabase', () => ({ supabaseAdmin: null }));

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { mediaOf } = require('../scripts/wix-backup/media');
const { wixFilesIn, addressesOf } = require('../scripts/wix-backup/addresses');
const { collect, fetchAll, uploadAll, listed, intros, clashes, readList, main } = require('../scripts/wix-backup/import-files');
const { targetOf, APPROVAL } = require('../scripts/wix-backup/target');
const { PRODUCTION_REFS } = require('../scripts/wix-backup/load');
const { createFakeSupabaseStorage } = require('./support/fakeSupabaseStorage.cjs');
const files = require('../utils/storage');

// ── made-up files ──
const bytes = (...parts) => Buffer.concat(parts.map((p) => (typeof p === 'number' ? Buffer.from([p]) : Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const le = (n, size) => { const b = Buffer.alloc(size); b.writeUIntLE(n, 0, size); return b; };
const png = (w, h, more = '') => bytes('\x89PNG\r\n\x1a\n', u32(13), 'IHDR', u32(w), u32(h), '\x08\x06\0\0\0', u32(0), more, u32(0), 'IEND', u32(0xae426082));
const riff = (kind, rest) => { const body = bytes('WEBP', kind, rest); return bytes('RIFF', le(body.length, 4), body); };
const exif = (turn) => { const t = bytes('Exif\0\0', 'MM', u16(42), u32(8), u16(1), u16(0x0112), u16(3), u32(1), u16(turn), u16(0), u32(0)); return bytes(0xff, 0xe1, u16(t.length + 2), t); };
const jpeg = (w, h, before = '') => bytes(0xff, 0xd8, before, 0xff, 0xc4, u16(4), 'xx', 0xff, 0xc2, u16(11), 8, u16(h), u16(w), '\x01\x01\x11\0', 'picture', 0xff, 0xd9);
const SOUND = bytes('ID3\x04\0\0\0\0\0\0', 'made-up sound');
const VIDEO = bytes(u32(24), 'ftypisom', u32(0), 'isommp42', 'made-up video');

describe('the size and kind of a file are read from the file', () => {
  it.each([
    ['png', png(1200, 800), 'image/png', 1200, 800],
    ['gif', bytes('GIF89a', le(30, 2), le(20, 2), 'xxxxxxx', 0x3b), 'image/gif', 30, 20],
    ['webp, plain', riff('VP8 ', bytes(le(10, 4), 'xxx\x9d\x01\x2a', le(1080, 2), le(1250, 2), 'xx')), 'image/webp', 1080, 1250],
    ['webp, lossless', riff('VP8L', bytes(le(10, 4), 0x2f, le(((800 - 1) << 14) | (600 - 1), 4), 'xxxxxx')), 'image/webp', 600, 800],
    ['webp, extended', riff('VP8X', bytes(le(10, 4), le(0, 4), le(5956 - 1, 3), le(3971 - 1, 3))), 'image/webp', 5956, 3971],
    ['jpeg', jpeg(640, 480), 'image/jpeg', 640, 480],
    ['jpeg from a phone held upright', jpeg(640, 480, exif(6)), 'image/jpeg', 480, 640],
    ['jpeg from a phone held level', jpeg(640, 480, exif(1)), 'image/jpeg', 640, 480],
    ['avif with tiles', bytes(u32(20), 'ftypavif', u32(0), 'mif1', u32(20), 'ispe', u32(0), u32(512), u32(512), u32(20), 'ispe', u32(0), u32(900), u32(700)), 'image/avif', 900, 700],
    ['sound', SOUND, 'audio/mpeg', null, null],
    ['aac', bytes(0xff, 0xf1, 'made-up sound with aac'), 'audio/aac', null, null],
    ['m4a', bytes(u32(24), 'ftypM4A ', u32(0), 'M4A mp42'), 'audio/mp4', null, null],
    ['video', VIDEO, 'video/mp4', null, null],
  ])('%s', (_, body, type, width, height) => expect(mediaOf(body)).toEqual({ type, width, height }));

  it.each([
    ['a page instead of a picture', Buffer.from('<!DOCTYPE html><title>Checking your request</title>')],
    ['half a png', png(1200, 800, 'x'.repeat(200)).subarray(0, 100)],
    ['half a jpeg', jpeg(640, 480, `${'\xff\xe0\x01\0'}${'x'.repeat(254)}`).subarray(0, 240)],
    ['a jpeg without its end', bytes(jpeg(640, 480).subarray(0, -2), 'x'.repeat(200))],
    ['half a webp', riff('VP8 ', Buffer.alloc(400)).subarray(0, 200)],
    ['nothing', Buffer.alloc(0)],
  ])('%s is not taken', (_, body) => expect(mediaOf(body)).toBeNull());
});

describe('which files a text names', () => {
  it('finds each form of address once, under the name with ~', () => {
    const found = wixFilesIn(`
      <img src="https://static.wixstatic.com/media/ab12_aa~mv2.jpg/v1/fill/w_980,h_653,al_c,q_85/ab12_aa~mv2.jpg">
      url(//static.wixstatic.com/media/ab12_aa%7Emv2.jpg) "https:\\/\\/x" &quot;https://static.wixstatic.com/media/ab12_bb~mv2.webp&quot;
      wix:image://v1/ab12_cc~mv2_d_3000_2000_s_2.png/name.png#originWidth=3000 wix:audio://v1/ab12_dd.mp3/Intro.mp3#duration=60
      https://video.wixstatic.com/video/ab12_ee/720p/mp4/file.mp4 sitePicture('ab12_ff~mv2.jpg')
      \`https://static.wixstatic.com/media/\${file}\` https://static.wixstatic.com/media/... https://static.wixstatic.com/media/<name>`);
    expect([...found.values()]).toEqual([
      { name: 'ab12_aa~mv2.jpg', kind: 'media' }, { name: 'ab12_bb~mv2.webp', kind: 'media' },
      { name: 'ab12_cc~mv2_d_3000_2000_s_2.png', kind: 'media' }, { name: 'ab12_dd.mp3', kind: 'mp3' },
      { name: 'ab12_ee', kind: 'video' }, { name: 'ab12_ff~mv2.jpg', kind: 'media' },
    ]);
  });
  it('asks Wix for the file as it was uploaded, not for a smaller one', () => {
    expect(addressesOf({ name: 'ab12_aa~mv2.jpg', kind: 'media' })).toEqual(['https://static.wixstatic.com/media/ab12_aa~mv2.jpg']);
    expect(addressesOf({ name: 'ab12_dd.mp3', kind: 'mp3' })).toEqual(['https://static.wixstatic.com/mp3/ab12_dd.mp3']);
    expect(addressesOf({ name: 'ab12_ee', kind: 'video' })[0]).toBe('https://video.wixstatic.com/video/ab12_ee/1080p/mp4/file.mp4');
  });
});

describe('the import', () => {
  let wix; let asked; let dir; let place;
  const onWix = new Map();
  const fetcher = async (address) => {
    const { host, pathname } = new URL(address);
    const res = await fetch(`http://127.0.0.1:${wix.address().port}/${host}${pathname}`, { signal: AbortSignal.timeout(5000) });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  };
  beforeAll(async () => {
    wix = http.createServer((req, res) => {
      asked.push(req.url);
      const body = onWix.get(decodeURIComponent(req.url.slice(1)));
      res.writeHead(body ? 200 : 404).end(body || 'gone');
    });
    await new Promise((r) => { wix.listen(0, '127.0.0.1', r); });
  });
  afterAll(() => new Promise((r) => { wix.close(r); wix.closeAllConnections(); }));
  beforeEach(() => {
    place = fs.mkdtempSync(path.join(os.tmpdir(), 'koott-wix-files-'));
    dir = path.join(place, 'files');
    asked = [];
    onWix.clear();
    onWix.set('static.wixstatic.com/media/a_1~mv2.png', png(3000, 2000));
    onWix.set('static.wixstatic.com/media/a_2~mv2.jpg', png(40, 30)); // a png under the name of a jpg
    onWix.set('static.wixstatic.com/mp3/a_3.mp3', SOUND);
    onWix.set('video.wixstatic.com/video/a_4/720p/mp4/file.mp4', VIDEO);
  });
  afterEach(() => fs.rmSync(place, { recursive: true, force: true })); // made just above

  const texts = 'static.wixstatic.com/media/a_1~mv2.png/v1/fill/w_980/a_1~mv2.png static.wixstatic.com/media/a_1%7Emv2.png static.wixstatic.com/media/a_2~mv2.jpg wix:audio://v1/a_3.mp3/x.mp3 video.wixstatic.com/video/a_4/480p/mp4/file.mp4';
  const listFile = () => path.join(place, 'list.json');
  const run = (text = texts, more = {}) => fetchAll({ files: wixFilesIn(text), dir, listFile: listFile(), fetcher, pauseMs: 0, library: {}, ...more });

  it('saves each file once, with size, kind and fingerprint from the file, and a second run does nothing', async () => {
    expect(await run()).toMatchObject({ total: 4, present: 0, fetched: 4, problems: [] });
    const list = readList(listFile());
    expect(Object.keys(list)).toEqual(['a_1~mv2.png', 'a_2~mv2.jpg', 'a_3.mp3', 'a_4']);
    expect(list['a_1~mv2.png']).toEqual({
      path: '/api/images/static-files/site/a_1-mv2.png', width: 3000, height: 2000, bytes: png(3000, 2000).length, type: 'image/png',
      sha256: require('crypto').createHash('sha256').update(png(3000, 2000)).digest('hex'),
    });
    expect(list['a_2~mv2.jpg']).toMatchObject({ type: 'image/png', width: 40 });
    expect(list['a_3.mp3']).toMatchObject({ type: 'audio/mpeg', width: null, height: null });
    expect(list.a_4).toMatchObject({ type: 'video/mp4', path: '/api/images/static-files/site/a_4.mp4' });
    expect(fs.readdirSync(dir).sort()).toEqual(['a_1-mv2.png', 'a_2-mv2.jpg', 'a_3.mp3', 'a_4.mp4']);

    asked = [];
    const before = fs.statSync(listFile()).mtimeMs;
    expect(await run()).toMatchObject({ present: 4, fetched: 0, problems: [] });
    expect(asked).toEqual([]);
    expect(fs.statSync(listFile()).mtimeMs).toBe(before);
  });

  it('names a file that cannot be had and keeps the others', async () => {
    onWix.set('static.wixstatic.com/media/a_9~mv2.png', Buffer.from('<html>not a picture, but long enough</html>'));
    const out = await run(`${texts} static.wixstatic.com/media/a_8~mv2.png static.wixstatic.com/media/a_9~mv2.png`);
    expect(out.fetched).toBe(4);
    expect(out.problems.sort()).toEqual(['a_8~mv2.png: HTTP 404', expect.stringMatching(/^a_9~mv2\.png: not a picture/)]);
    expect(Object.keys(readList(listFile()))).toHaveLength(4);
    expect(fs.readdirSync(dir)).toHaveLength(4);
  });

  it('stops before the first request when two names would become the same file, also one listed earlier', async () => {
    const pair = 'static.wixstatic.com/media/a_1~mv2.png static.wixstatic.com/media/a_1-mv2.png';
    expect(clashes(wixFilesIn(pair))).toEqual(['a_1~mv2.png and a_1-mv2.png']);
    expect((await run(pair)).problems).toEqual(['a_1~mv2.png and a_1-mv2.png would become the same file']);
    expect(asked).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    await run();
    asked = [];
    expect((await run('static.wixstatic.com/media/A_1~mv2.png')).problems).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  it('fetches a file again when the folder is gone, and refuses another one in its place', async () => {
    await run();
    fs.rmSync(path.join(dir, 'a_1-mv2.png'));
    expect(await run()).toMatchObject({ present: 3, fetched: 1, problems: [] });
    fs.rmSync(path.join(dir, 'a_1-mv2.png'));
    onWix.set('static.wixstatic.com/media/a_1~mv2.png', png(1, 1));
    expect((await run()).problems).toEqual(['a_1~mv2.png: Wix gives another file than the listed one']);
    fs.writeFileSync(path.join(dir, 'a_2-mv2.jpg'), png(2, 2));
    expect((await run()).problems.join()).toMatch(/a_2~mv2\.jpg: .* is not the listed file/);
    expect(readList(listFile())['a_1~mv2.png'].width).toBe(3000);
  });

  it('a dry run writes nothing and asks for nothing', async () => {
    const out = await run(texts, { dry: true });
    expect(out.wouldFetch).toHaveLength(4);
    expect(asked).toEqual([]);
    expect(fs.readdirSync(place)).toEqual([]);
  });

  it('reads code, styles and backups, and leaves tests out', async () => {
    const code = path.join(place, 'src');
    fs.mkdirSync(path.join(code, '__tests__'), { recursive: true });
    fs.mkdirSync(path.join(code, 'images'));
    fs.writeFileSync(path.join(code, 'page.tsx'), "sitePicture('a_1~mv2.png')");
    fs.writeFileSync(path.join(code, 'images', 'style.css'), 'url(https://static.wixstatic.com/media/a_2~mv2.jpg)');
    fs.writeFileSync(path.join(code, '__tests__', 'x.ts'), 'https://static.wixstatic.com/media/a_7~mv2.jpg');
    fs.writeFileSync(path.join(code, 'x.test.ts'), 'https://static.wixstatic.com/media/a_7~mv2.jpg');
    const out = await collect([code]);
    expect([...out.files.keys()].sort()).toEqual(['a_1~mv2.png', 'a_2~mv2.jpg']);
    expect(out.counts).toEqual([{ place: code, files: 2 }]);
  });

  it('a picture of Wix\'s own library is never fetched: open, left out, or our own in its place', async () => {
    const [open, out, given] = ['11062b_1~mv2.jpg', '11062b_2~mv2.jpg', '11062b_3~mv2.jpg'];
    const all = [open, out, given].map((n) => `static.wixstatic.com/media/${n}/v1/fill/w_980/${n}`).join(' ');
    [open, out, given].forEach((n) => onWix.set(`static.wixstatic.com/media/${n}`, png(9, 9)));
    const library = { [open]: { by: null }, [out]: { by: null, leaveOut: 'the user, 1 January' }, [given]: { by: 'tea.png', alt: 'Tea' } };
    const more = { library };

    const first = await run(`${texts} ${all}`, more);
    expect(first).toMatchObject({ total: 4, fetched: 4, open: [open] });
    expect(first.problems).toEqual([expect.stringMatching(/^11062b_3~mv2\.jpg: its replacement .*tea\.png is not there$/)]);
    fs.writeFileSync(path.join(dir, 'tea.png'), png(70, 50));
    expect(await run(`${texts} ${all}`, more)).toMatchObject({ present: 4, fetched: 0, problems: [], open: [open] });
    const list = readList(listFile());
    expect([list[open], list[out]]).toEqual([{ replace: true }, { replace: true }]);
    expect(list[given]).toMatchObject({ path: '/api/images/static-files/site/tea.png', width: 70, height: 50, type: 'image/png' });
    expect(asked.join()).not.toMatch(/11062b_/);
    expect(listed(list, dir).map((f) => f.key).sort()).toEqual(['site/a_1-mv2.png', 'site/a_2-mv2.jpg', 'site/a_3.mp3', 'site/a_4.mp4', 'site/tea.png']);

    // One that is among our files already is named as it stands there.
    expect((await run(texts, { library: { ...library, [open]: { by: 'a_1~mv2.png', alt: 'One' } } })).problems).toEqual([]);
    expect(readList(listFile())[open]).toEqual(readList(listFile())['a_1~mv2.png']);
    expect(listed(readList(listFile()), dir)).toHaveLength(5);

    // Two of them may have one replacement; nothing else may have its name, and an unknown one is named.
    expect((await run(all, { library: { ...library, [open]: { by: 'tea.png', alt: '' } } })).problems).toEqual([]);
    expect(listed(readList(listFile()), dir)).toHaveLength(5);
    expect((await run('', { library: { ...library, [given]: { by: 'a_1-mv2.png', alt: '' } } })).problems).toEqual([expect.stringMatching(/would become the same file/)]);
    expect((await run(all, { library: {} })).problems.sort()).toEqual([open, out, given].map((n) => expect.stringContaining(`${n}: from Wix's own library, and not in`)));
  });

  describe('the upload', () => {
    let supabase; let storage;
    beforeEach(async () => { supabase = createFakeSupabaseStorage(); storage = files.withClient(supabase.client); await run(); });
    const upload = (more = {}) => uploadAll({ files: listed(readList(listFile()), dir), storage, ...more });

    it('puts each file into the public folder with its real kind, and a second run changes nothing', async () => {
      expect(await upload({ dry: true })).toMatchObject({ uploaded: 4, problems: [] });
      expect(supabase.file('static-files', 'site/a_1-mv2.png')).toBeNull();
      expect(await upload()).toEqual({ total: 4, present: 0, uploaded: 4, problems: [] });
      const saved = supabase.file('static-files', 'site/a_2-mv2.jpg');
      expect(saved.type).toBe('image/png');
      expect(saved.body.equals(png(40, 30))).toBe(true);
      const put = jest.spyOn(storage, 'put');
      expect(await upload()).toEqual({ total: 4, present: 4, uploaded: 0, problems: [] });
      expect(put).not.toHaveBeenCalled();
    });

    it('takes the therapists\' voice intros along, also those that came from Wix, and names one that did not', async () => {
      const all = intros(dir);
      expect(all).toHaveLength(14);
      const away = all.filter((f) => path.dirname(f.at) === dir);
      expect(away.map((f) => f.key)).toEqual(['live/nikita-elizabeth-roy.mp3', 'live/sreelakshmi-n.mp3', 'live/swathi-t-o.mp3']);
      const named = (await collect([path.join(__dirname, '..', 'data', 'wix-more-files.txt')])).files;
      expect([...named.values()]).toEqual(away.map((f) => ({ name: path.basename(f.at), kind: 'mp3' })));
      away.slice(1).forEach((f) => fs.writeFileSync(f.at, SOUND));
      expect(await upload({ files: all })).toEqual({ total: 14, present: 0, uploaded: 13, problems: ['voice intro of nikita-elizabeth-roy: not in the folder; run fetch first'] });
      expect(supabase.file('therapist-voice', 'live/swathi-t-o.mp3')).toMatchObject({ type: 'audio/mpeg' });
      expect(supabase.file('therapist-voice', 'live/jalita-james.mp3').type).toBe('audio/mpeg');
    });

    it('replaces a damaged one of the same length, and names what it cannot do', async () => {
      await upload();
      const other = Buffer.from(SOUND); other[other.length - 1] ^= 1;
      supabase.place('static-files', 'site/a_3.mp3', other, 'audio/mpeg');
      expect(await upload()).toMatchObject({ present: 3, uploaded: 1, problems: [] });
      expect(supabase.file('static-files', 'site/a_3.mp3').body.equals(SOUND)).toBe(true);
      fs.rmSync(path.join(dir, 'a_3.mp3'));
      fs.writeFileSync(path.join(dir, 'a_1-mv2.png'), png(3, 3));
      expect((await upload()).problems.sort()).toEqual([expect.stringMatching(/^a_1~mv2\.png: .*not the listed one/), expect.stringMatching(/^a_3\.mp3: not in the folder/)]);
      supabase.state.mode = 'dead';
      const down = await upload();
      expect(down.problems).toHaveLength(4);
      expect(down.uploaded).toBe(0);
    });
  });
});

describe('where it may write', () => {
  const LOCAL = { KOOTT_ENV: 'local', SUPABASE_URL: 'http://127.0.0.1:55998', DATABASE_URL: 'postgresql://u:p@127.0.0.1:55997/postgres' };
  const PRODUCTION = { KOOTT_ENV: 'production', NODE_ENV: 'production', DATABASE_API_URL: 'https://db.example.test', DATABASE_URL: 'postgresql://u:p@db.example.test/koott' };
  const refused = (argv, env, needs) => targetOf(argv, env, needs).reason;

  it('a target that is named and fits', () => {
    expect(targetOf(['--target', 'local'], LOCAL)).toEqual({ ok: true, target: 'local' });
    expect(targetOf(['--target', 'staging'], { ...PRODUCTION, KOOTT_ENV: 'staging' })).toEqual({ ok: true, target: 'staging' });
    expect(targetOf(['--target', 'production', '--approve', APPROVAL], PRODUCTION)).toEqual({ ok: true, target: 'production' });
  });
  it('nothing else', () => {
    expect(refused([], LOCAL)).toMatch(/Name the target/);
    expect(refused(['--target'], LOCAL)).toMatch(/Name the target/);
    expect(refused(['--target', 'demo'], LOCAL)).toMatch(/Unknown --target/);
    expect(refused(['--target', 'staging'], LOCAL)).toMatch(/KOOTT_ENV is local/);
    expect(refused(['--target', 'local'], { ...LOCAL, KOOTT_ENV: '' })).toMatch(/KOOTT_ENV is not set/);
    expect(refused(['--target', 'local'], { ...LOCAL, DATABASE_URL: PRODUCTION.DATABASE_URL })).toMatch(/DATABASE_URL is not on this machine/);
    expect(refused(['--target', 'staging'], { ...LOCAL, KOOTT_ENV: 'staging' })).toMatch(/is on this machine/);
    expect(refused(['--target', 'staging'], { ...PRODUCTION, KOOTT_ENV: 'staging', SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co' })).toMatch(/Supabase project/);
    expect(refused(['--target', 'production'], PRODUCTION)).toMatch(/needs --approve/);
    expect(refused(['--target', 'production', '--approve', 'yes'], PRODUCTION)).toMatch(/needs --approve/);
    expect(refused(['--target', 'local'], { KOOTT_ENV: 'local' }, ['DATABASE_URL'])).toMatch(/DATABASE_URL is not set/);
  });
  it.each(PRODUCTION_REFS)('never the production Supabase project %s, in any form', (ref) => {
    const ok = ['--target', 'production', '--approve', APPROVAL];
    const key = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ ref, role: 'service_role' })).toString('base64url')}.c2ln`;
    [
      [[...ok, '--dir', ref], PRODUCTION],
      [ok, { ...PRODUCTION, SUPABASE_URL: `https://${ref}.supabase.co` }],
      [ok, { ...PRODUCTION, SUPABASE_URL: `https://%${ref.charCodeAt(0).toString(16)}${ref.slice(1).toUpperCase()}.supabase.co` }],
      [ok, { ...PRODUCTION, DATABASE_URL: `postgresql://postgres.${ref}:p@pooler.example.test/postgres` }],
      [ok, { ...PRODUCTION, PGOPTIONS: `reference=${ref}` }],
      [ok, { ...PRODUCTION, SUPABASE_REF: ref }],
      [ok, { ...PRODUCTION, SUPABASE_SERVICE_ROLE_KEY: key }],
      [['--target', 'local'], { ...LOCAL, SUPABASE_URL: `https://${ref}.supabase.co` }],
    ].forEach(([argv, env]) => expect(refused(argv, env)).toMatch(/production Supabase project/));
  });
  it('the commands stop before they read or write anything', async () => {
    const at = ['--dir', '/nowhere/at/all', '--list', '/nowhere/at/all.json'];
    await expect(main(['upload', ...at], LOCAL)).rejects.toThrow(/Refusing to run: Name the target/);
    await expect(main(['upload', '--target', 'production', ...at], PRODUCTION)).rejects.toThrow(/needs --approve/);
    await expect(main(['fetch', '--database', '--target', 'staging', ...at], LOCAL)).rejects.toThrow(/Refusing to run/);
    await expect(main([], LOCAL)).rejects.toThrow(/Say fetch or upload/);
  });
});
