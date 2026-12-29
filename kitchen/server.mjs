// Kitchen app server: no dependencies, runs inside Home Assistant.
//
// Port 8099 (ingress): the site plus a small API for ratings, cooked marks and
//   unpacking ticks. Only Home Assistant's ingress proxy may connect, and it has
//   already logged the person in.
// Port 8098 (LAN): lets scripts/app.ts replace the site and read what we've
//   entered. Every request must be signed with the private half of publish.pub,
//   which never leaves the computer that publishes.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';

const HERE = import.meta.dirname;
const DATA = process.env.KITCHEN_DATA ?? '/data';
const DEV = process.env.KITCHEN_DEV === '1'; // local testing: accept loopback, fake a user
const KEY = createPublicKey(readFileSync(process.env.KITCHEN_KEY ?? join(HERE, 'publish.pub'), 'utf8'));
if (KEY.asymmetricKeyType !== 'ed25519') throw new Error('publish.pub must be an Ed25519 public key');
const INGRESS = '172.30.32.2';
const SITE = join(DATA, 'site');
const STATE = join(DATA, 'state.json');
const BASE = '/__KITCHEN_BASE__'; // the site is built with this base; swapped per request
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

mkdirSync(DATA, { recursive: true });
if (!existsSync(SITE)) {
  if (existsSync(`${SITE}.old`)) renameSync(`${SITE}.old`, SITE); // stopped halfway through a publish
  else cpSync(join(HERE, 'site'), SITE, { recursive: true });
}

// ---------- state ----------
// meals: "<plan>/<track>/<recipe>" -> { cooked?: date|null, ratings: { userId: { name, stars, note, at } } }
// ticks: "<list>" -> { "<item>": { by, at } }
let state = { meals: {}, ticks: {} };
if (existsSync(STATE)) {
  // Fail loudly on a damaged file instead of starting empty and overwriting it.
  state = { ...state, ...JSON.parse(readFileSync(STATE, 'utf8')) };
}
function save(next) {
  writeFileSync(`${STATE}.tmp`, JSON.stringify(next, null, 1));
  renameSync(`${STATE}.tmp`, STATE);
  state = next;
}

class Bad extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const need = (ok, message) => { if (!ok) throw new Bad(400, message); };

const actions = {
  '/api/meal'({ key, cooked, stars, note }, me) {
    need(typeof key === 'string' && /^\d{4}-w\d{2}\/\d+\/[a-z0-9-]+$/.test(key), 'bad meal');
    need(cooked === undefined || typeof cooked === 'boolean', 'bad cooked');
    need(stars == null || (Number.isInteger(stars) && stars >= 1 && stars <= 5), 'bad stars');
    need(note === undefined || (typeof note === 'string' && note.length <= 1000), 'bad note');
    const next = structuredClone(state);
    const meal = (next.meals[key] ??= { ratings: {} });
    if (cooked !== undefined) meal.cooked = cooked ? (meal.cooked ?? today()) : null;
    if (stars !== undefined || note !== undefined) {
      const mine = (meal.ratings[me.id] ??= { stars: null, note: '' });
      mine.name = me.name;
      mine.at = new Date().toISOString();
      if (stars !== undefined) mine.stars = stars;
      if (note !== undefined) mine.note = note.trim();
      if (stars) meal.cooked ??= today(); // rating a meal means we ate it
      if (!mine.stars && !mine.note) delete meal.ratings[me.id];
    }
    save(next);
  },
  '/api/tick'({ list, item, done, reset }, me) {
    need(typeof list === 'string' && /^[\w:-]{1,80}$/.test(list) && list !== '__proto__', 'bad list');
    const next = structuredClone(state);
    if (reset === true) {
      delete next.ticks[list];
    } else {
      need(typeof item === 'string' && item.length > 0 && item.length <= 300 && item !== '__proto__', 'bad item');
      need(typeof done === 'boolean', 'bad done');
      const ticks = (next.ticks[list] ??= {});
      if (done) ticks[item] = { by: me.name, at: new Date().toISOString() };
      else delete ticks[item];
    }
    save(next);
  },
};

// ---------- http helpers ----------
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Bad(413, 'too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
const parse = (buf) => {
  let v;
  try { v = JSON.parse(buf.toString('utf8')); } catch { throw new Bad(400, 'not JSON'); }
  need(v && typeof v === 'object' && !Array.isArray(v), 'not an object');
  return v;
};
const serve = (handler) => createServer((req, res) => {
  handler(req, res).catch((e) => {
    if (!(e instanceof Bad)) console.error(e);
    if (res.headersSent) res.destroy();
    else json(res, e.status ?? 500, { error: e instanceof Bad ? e.message : 'server error' });
  });
});
const remote = (req) => (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');

// ---------- the site ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};
const REBASE = new Set(['.html', '.css', '.js']);

/** The front page follows the calendar, so a new week shows up without a publish. */
function homePage() {
  try {
    const days = JSON.parse(readFileSync(join(SITE, 'schedule.json'), 'utf8'));
    const now = today();
    const hit = days.filter((d) => d.from <= now).at(-1);
    if (hit?.plan) return `home/${hit.plan}/index.html`;
  } catch {}
  return 'index.html';
}

function sendFile(req, res, pathname) {
  let rel;
  try { rel = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, ''); } catch { throw new Bad(400, 'bad path'); }
  if (rel === '' || rel === '.') rel = homePage();
  else if (rel.endsWith(sep) || !extname(rel)) rel = join(rel, 'index.html');
  const file = join(SITE, rel);
  if (rel.includes('\0') || !file.startsWith(SITE + sep)) throw new Bad(400, 'bad path');
  let body;
  try { body = readFileSync(file); } catch { throw new Bad(404, 'not found'); }
  const ext = extname(file);
  if (REBASE.has(ext)) {
    const given = String(req.headers['x-forwarded-prefix'] ?? req.headers['x-ingress-path'] ?? '');
    const prefix = /^(\/[\w-]+)*$/.test(given) ? given : '';
    body = body.toString('utf8').replaceAll(BASE, prefix);
  }
  res.writeHead(200, {
    'content-type': TYPES[ext] ?? 'application/octet-stream',
    'cache-control': rel.startsWith('_astro') ? 'private, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const ingress = serve(async (req, res) => {
  const from = remote(req);
  if (from !== INGRESS && !(DEV && ['127.0.0.1', '::1'].includes(from))) throw new Bad(403, 'forbidden');
  const { pathname } = new URL(req.url, 'http://x');
  const header = (n) => Buffer.from(String(req.headers[n] ?? ''), 'latin1').toString('utf8');
  const id = header('x-remote-user-id') || (DEV ? 'dev' : 'unknown');
  const me = {
    id: /^[\w-]{1,64}$/.test(id) && id !== '__proto__' ? id : 'unknown',
    name: header('x-remote-user-display-name') || header('x-remote-user-name') || (DEV ? 'Dev' : 'Someone'),
  };
  if (pathname === '/api/state' && req.method === 'GET') return json(res, 200, { me, ...state });
  if (Object.hasOwn(actions, pathname) && req.method === 'POST') {
    if (!String(req.headers['content-type']).startsWith('application/json')) throw new Bad(415, 'JSON only');
    actions[pathname](parse(await readBody(req, 16_384)), me);
    return json(res, 200, { me, ...state });
  }
  if (!['GET', 'HEAD'].includes(req.method) || pathname.startsWith('/api/')) throw new Bad(404, 'not found');
  sendFile(req, res, pathname);
});

// ---------- signed publish and sync ----------
let lastStamp = Date.now(); // nothing signed before we started, so a restart can't allow a replay
function checkSignature(req, path, body) {
  const stamp = Number(req.headers['x-kitchen-time']);
  const hash = createHash('sha256').update(body).digest('hex');
  const signature = Buffer.from(String(req.headers['x-kitchen-signature'] ?? ''), 'hex');
  if (!verify(null, Buffer.from(`${req.method}\n${path}\n${stamp}\n${hash}`), KEY, signature)) throw new Bad(401, 'bad signature');
  if (Math.abs(Date.now() - stamp) > 5 * 60_000) throw new Bad(401, 'clocks differ by more than 5 minutes');
  if (stamp <= lastStamp) throw new Bad(401, 'already used');
  lastStamp = stamp;
}

function installSite({ files }) {
  need(files && typeof files === 'object' && typeof files['index.html'] === 'string', 'no index.html');
  const fresh = `${SITE}.new`;
  rmSync(fresh, { recursive: true, force: true });
  for (const [name, data] of Object.entries(files)) {
    const file = join(fresh, name);
    need(file.startsWith(fresh + sep) && !name.includes('\0') && typeof data === 'string', `bad file ${name}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(data, 'base64'));
  }
  rmSync(`${SITE}.old`, { recursive: true, force: true });
  if (existsSync(SITE)) renameSync(SITE, `${SITE}.old`);
  renameSync(fresh, SITE);
  rmSync(`${SITE}.old`, { recursive: true, force: true });
  return Object.keys(files).length;
}

const publish = serve(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  // Turn strangers away before reading a large body.
  if (!/^[0-9a-f]{128}$/.test(String(req.headers['x-kitchen-signature'] ?? ''))) throw new Bad(401, 'not signed');
  const body = await readBody(req, 30_000_000);
  checkSignature(req, pathname, body);
  if (pathname === '/state' && req.method === 'GET') return json(res, 200, state);
  if (pathname === '/site' && req.method === 'PUT') {
    const count = installSite(parse(body));
    console.log(`Published ${count} files`);
    return json(res, 200, { files: count });
  }
  throw new Bad(404, 'not found');
});

const PORT = Number(process.env.KITCHEN_PORT ?? 8099);
ingress.listen(PORT, () => console.log(`Kitchen on ${PORT}`));
publish.listen(PORT - 1, () => console.log(`Publish on ${PORT - 1}`));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
