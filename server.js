// Party queue server for Resonus.
//
// The host app (Resonus, in the car) opens a session here. The server draws a
// QR code that points guests at /join/<id>. A guest searches and adds songs
// from that page. Neither the guest page nor this server ever sees the host's
// music-server address or credentials: searches are relayed to the host app,
// which runs them against its own library, and only (id, title, artist, album)
// travel back.
//
// Env (all optional):
//   PORT          listen port (Render sets it)
//   PUBLIC_URL    e.g. https://my-party.onrender.com  (else derived from the request)
//   HOST_KEY      if set, creating a session needs header x-host-key: <HOST_KEY>
//   MAX_SESSIONS  default 200
import { radioRoutes } from './radio.js';
import { gameRoutes } from './games.js';
import { recordLikes, recordPlay, tripMessage, tripRoutes } from './trips.js';
import express from 'express';
import compression from 'compression';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST_KEY = process.env.HOST_KEY || '';
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS) || 200;
const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes
const DEFAULT_TTL_H = 8;
const MAX_TTL_H = 24;
const SEARCH_GAP_MS = 800;
const ADD_GAP_MS = 400; // flood guard only: there is no cap on how many songs a guest adds
const MAX_LIB_SONGS = 10000;
const MAX_LIB_PLAYLISTS = 200;
const MAX_OFFERED = 300; // song ids remembered per guest

/** @type {Map<string, Session>} */
const sessions = new Map();


const rid = (n) => Array.from({ length: n }, () => ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)]).join('');
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function newSession({ maxPerGuest, ttlHours }) {
  let id;
  do id = rid(8);
  while (sessions.has(id));
  const ttl = Math.min(Math.max(Number(ttlHours) || DEFAULT_TTL_H, 0.25), MAX_TTL_H);
  const s = {
    id,
    hostToken: crypto.randomBytes(24).toString('hex'),
    createdAt: Date.now(),
    expiresAt: Date.now() + ttl * 3600_000,
    // 0 = no limit. Only a number the host asks for is applied.
    maxPerGuest: Number(maxPerGuest) > 0 ? Math.min(Number(maxPerGuest), 1000) : 0,
    total: 0,
    // What the host shared: { songs, playlists, updatedAt } and the ids in it.
    library: null,
    knownIds: new Set(),
    host: null, // ws
    guests: new Map(), // guestId -> { ws, name, added, offered:Set, lastSearch, lastAdd }
    nowPlaying: null,
    owners: new Map(), // entry number -> guestId
    voteSkip: true,
    votes: new Set(),
    upNext: [],
    covers: new Map(), // album key -> { buf, type }
    meta: new Map(), // songId -> { title, artist }
    log: [], // what guests added, newest last
    seq: 0, // numbers the log entries
    likers: new Map(), // entry number -> Set of guestIds (never sent to guests)
  };
  sessions.set(id, s);
  return s;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(s, obj) {
  for (const g of s.guests.values()) send(g.ws, obj);
}
function endSession(s, reason) {
  broadcast(s, { type: 'ended', reason });
  for (const g of s.guests.values()) g.ws?.close(4000, 'ended');
  s.host?.close(4000, 'ended');
  sessions.delete(s.id);
}

// ── HTTP ────────────────────────────────────────────────────────────────────
const app = express();
tripRoutes(app);
radioRoutes(app);
gameRoutes(app, sessions, (req) => baseUrl(req));
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(compression());
const small = express.json({ limit: '4kb' });
const big = express.json({ limit: '8mb' });

const baseUrl = (req) =>
  (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

app.get('/health', (_req, res) => res.json({ ok: true, sessions: sessions.size }));

// Light per-IP limit on session creation.
const createHits = new Map();
setInterval(() => createHits.clear(), 60_000).unref();

app.post('/api/sessions', small, (req, res) => {
  if (HOST_KEY && !safeEqual(req.get('x-host-key') || '', HOST_KEY)) {
    return res.status(401).json({ error: 'bad host key' });
  }
  const hits = (createHits.get(req.ip) || 0) + 1;
  createHits.set(req.ip, hits);
  if (hits > 10) return res.status(429).json({ error: 'slow down' });
  if (sessions.size >= MAX_SESSIONS) return res.status(503).json({ error: 'server full' });
  const s = newSession(req.body || {});
  const base = baseUrl(req);
  res.json({
    id: s.id,
    hostToken: s.hostToken,
    joinUrl: `${base}/join/${s.id}`,
    qrUrl: `${base}/api/sessions/${s.id}/qr.png`,
    expiresAt: s.expiresAt,
    maxPerGuest: s.maxPerGuest,
  });
});

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const num = (v) => (Number.isFinite(v) && v > 0 && v < 1e6 ? Math.round(v) : 0);

// The host app pushes what is in its library so guests can browse it.
// Display fields only; anything else the app sends is dropped here.
app.post('/api/sessions/:id/library', big, (req, res) => {
  const s = sessions.get(req.params.id);
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!s || !safeEqual(token, s.hostToken)) return res.status(404).json({ error: 'no such session' });
  const { songs, playlists, orders } = req.body || {};
  if (!Array.isArray(songs) || !Array.isArray(playlists)) {
    return res.status(400).json({ error: 'expected { songs: [], playlists: [] }' });
  }
  const outSongs = [];
  const ids = new Set();
  for (const x of songs.slice(0, MAX_LIB_SONGS)) {
    const id = str(x?.id, 200);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    const year = Number.isInteger(x?.year) && x.year > 1000 && x.year < 3000 ? x.year : 0;
    outSongs.push({ id, title: str(x?.title, 120), artist: str(x?.artist, 120), album: str(x?.album, 120), year,
      albumId: str(x?.albumId, 200), duration: num(x?.duration), track: num(x?.track), disc: num(x?.disc) });
  }
  const outLists = playlists.slice(0, MAX_LIB_PLAYLISTS).map((p) => ({
    id: str(p?.id, 200),
    name: str(p?.name, 120),
    songIds: (Array.isArray(p?.songIds) ? p.songIds : []).slice(0, 5000).map((i) => str(i, 200)).filter((i) => ids.has(i)),
  })).filter((p) => p.id && p.name);
  // Ready-made orders of songs the host already sorted: recently added, most
  // played, recently played. Ids only, and only ones that are in `songs`.
  const outOrders = {};
  for (const key of ['added', 'frequent', 'recent']) {
    const list = Array.isArray(orders?.[key]) ? orders[key] : [];
    outOrders[key] = list.slice(0, 500).map((i) => str(i, 200)).filter((i) => ids.has(i));
  }
  s.library = { songs: outSongs, playlists: outLists, orders: outOrders, updatedAt: Date.now() };
  s.knownIds = ids;
  for (const x of outSongs) s.meta.set(x.id, { title: x.title, artist: x.artist, year: x.year });
  broadcast(s, { type: 'library-updated' });
  res.json({ ok: true, songs: outSongs.length, playlists: outLists.length });
});

app.post('/api/sessions/:id/covers', express.json({ limit: '100kb' }), (req, res) => {
  const s = sessions.get(req.params.id);
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!s || !safeEqual(token, s.hostToken)) return res.status(404).json({ error: 'no such session' });
  const key = str(req.body?.key, 260);
  const buf = Buffer.from(str(req.body?.data, 90_000), 'base64');
  const magic = buf.subarray(0, 4).toString('hex');
  const type = magic.startsWith('ffd8ff') ? 'image/jpeg' : magic === '89504e47' ? 'image/png' : magic === '52494646' ? 'image/webp' : '';
  if (!key || !type || s.covers.size >= 300) return res.status(400).json({ error: 'not stored' });
  s.covers.set(key, { buf, type });
  broadcast(s, { type: 'covers', keys: [key] });
  res.json({ ok: true });
});

app.get('/api/sessions/:id/cover', (req, res) => {
  const c = sessions.get(req.params.id)?.covers.get(String(req.query.k || ''));
  if (!c) return res.status(404).end();
  res.set({ 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' }).type(c.type).send(c.buf);
});

// Public on purpose: the guest page loads it. Session ids are unguessable.
app.get('/api/sessions/:id/library', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'no such session' });
  if (!s.library) return res.status(204).end();
  res.set('Cache-Control', 'no-store').json(s.library);
});

app.delete('/api/sessions/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!s || !safeEqual(token, s.hostToken)) return res.status(404).json({ error: 'no such session' });
  endSession(s, 'host closed');
  res.json({ ok: true });
});

// The QR is public on purpose: the car's media host downloads it as artwork.
// A TV announces itself with a private id and shows a short code. Only the host's app can
// mark a TV as trusted, and only a trusted TV is sent the song's address.
const tvs = new Map();
const netOf = (req) => String(req.get('x-forwarded-for') || req.ip).split(',')[0].trim();
const isHost = (req, s) => safeEqual((req.get('authorization') || '').replace(/^Bearer /, ''), s.hostToken);
app.post('/api/tvs/hello', small, (req, res) => {
  const id = String(req.body?.id || '');
  if (!/^[a-z0-9]{20,40}$/.test(id)) return res.status(400).json({ error: 'bad-id' });
  if (tvs.size > 200) tvs.clear();
  const code = String(100000 + (crypto.createHash('sha256').update(id).digest().readUInt32BE(0) % 900000));
  tvs.set(id, { ...tvs.get(id), code, net: netOf(req), seen: Date.now() });
  res.json({ code });
});
app.get('/api/sessions/:id/tvs', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s || !isHost(req, s)) return res.status(404).json({ error: 'not-found' });
  res.json([...tvs.values()].filter((t) => t.net === netOf(req) && Date.now() - t.seen < 15000).map((t) => t.code));
});
app.post('/api/sessions/:id/tv', small, (req, res) => {
  const s = sessions.get(req.params.id);
  const t = [...tvs.values()].find((x) => x.code === String(req.body?.code || ''));
  if (!s || !t) return res.status(404).json({ error: 'not-found' });
  t.trusted = isHost(req, s) || (t.session === s.id && t.trusted);
  t.session = s.id;
  res.json({ ok: true });
});
app.get('/api/tv/:id', (req, res) => {
  const t = tvs.get(req.params.id);
  if (t) t.seen = Date.now();
  const s = sessions.get(t?.session);
  if (!s) return res.json({ paired: false, known: Boolean(t) });
  const audio = t.trusted && s.audio?.url ? { ...s.audio, age: (Date.now() - s.audio.at) / 1000 } : null;
  res.set('cache-control', 'no-store').json({ paired: true, known: true, now: s.nowPlaying, next: s.upNext || [], qr: `/api/sessions/${s.id}/qr.png`, audio });
});
app.get('/tv/now', (_req, res) => res.sendFile(new URL('./public/nowtv.html', import.meta.url).pathname));
app.get('/api/sessions/:id/qr.png', async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).end();
  const png = await QRCode.toBuffer(`${baseUrl(req)}/join/${s.id}`, {
    type: 'png',
    width: 768,
    margin: 4, // quiet zone, matters for scanning off a car screen
    errorCorrectionLevel: 'M',
    color: { dark: '#000000', light: '#ffffff' },
  });
  res.set('Cache-Control', 'public, max-age=600').type('png').send(png);
});

app.get('/join/:id', (req, res) => {
  if (!sessions.has(req.params.id)) {
    return res
      .status(404)
      .type('html')
      .send('<meta name="viewport" content="width=device-width"><body style="font-family:sans-serif;background:#111;color:#eee;text-align:center;padding:3rem"><h2>This session has ended</h2><p>Ask the driver to show a new QR code.</p>');
  }
  res.sendFile(path.join(__dirname, 'public', 'guest.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// ── WebSocket ───────────────────────────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.ctx = null; // { role, session, guestId }
  const helloTimer = setTimeout(() => ws.ctx || ws.close(4001, 'no hello'), 10_000);

  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!m || typeof m.type !== 'string') return;
    if (!ws.ctx) return hello(ws, m);
    ws.ctx.role === 'host' ? onHost(ws, m) : onGuest(ws, m);
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    const c = ws.ctx;
    if (!c) return;
    const s = c.session;
    if (c.role === 'host') {
      if (s.host === ws) {
        s.host = null;
        broadcast(s, { type: 'host', online: false });
      }
    } else {
      const g = s.guests.get(c.guestId);
      if (g && g.ws === ws) g.ws = null; // keep counts so a reconnect cannot reset them
    }
  });
});

function hello(ws, m) {
  const s = sessions.get(clip(m.id, 16));
  if (!s || Date.now() > s.expiresAt) {
    send(ws, { type: 'error', error: 'unknown-session' });
    return ws.close(4004, 'unknown session');
  }
  if (m.type === 'host') {
    if (!safeEqual(clip(m.token, 80), s.hostToken)) return ws.close(4003, 'bad token');
    s.host?.close(4002, 'replaced');
    s.host = ws;
    ws.ctx = { role: 'host', session: s };
    send(ws, { type: 'hello', id: s.id, maxPerGuest: s.maxPerGuest, expiresAt: s.expiresAt });
    broadcast(s, { type: 'host', online: true });
    return;
  }
  if (m.type === 'guest') {
    let guestId = clip(m.guestId, 32);
    if (!/^[a-z0-9]{8,32}$/.test(guestId)) guestId = rid(12);
    let g = s.guests.get(guestId);
    if (!g) {
      if (s.guests.size >= 200) return ws.close(4005, 'full');
      g = { ws: null, name: '', added: 0, offered: new Set(), lastSearch: 0, lastAdd: 0 };
      s.guests.set(guestId, g);
    }
    g.ws?.close(4002, 'replaced');
    g.ws = ws;
    g.name = clip(m.name, 20).replace(/[\r\n]/g, ' ').trim();
    ws.ctx = { role: 'guest', session: s, guestId };
    send(ws, {
      type: 'welcome',
      trip: s.trip?.id ?? null,
      guestId,
      remaining: s.maxPerGuest > 0 ? Math.max(0, s.maxPerGuest - g.added) : null,
      hostOnline: !!s.host,
      nowPlaying: s.nowPlaying,
      log: s.log,
      upNext: s.upNext,
      covers: [...s.covers.keys()],
      mine: s.log.filter((e) => s.owners.get(e.n) === guestId).map((e) => e.n),
    });
    s.host && send(s.host, { type: 'guests', count: [...s.guests.values()].filter((x) => x.ws).length });
  }
}

function onGuest(ws, m) {
  const { session: s, guestId } = ws.ctx;
  const g = s.guests.get(guestId);
  const now = Date.now();
  if (!s.host) return send(ws, { type: 'error', error: 'host-offline', reqId: m.reqId });

  if (m.type === 'name') {
    g.name = clip(m.name, 20).replace(/[\r\n]/g, ' ').trim();
    return;
  }
  if (m.type === 'like') {
    const e = s.log.find((x) => x.n === m.n);
    if (!e || now - (g.lastLike || 0) < 250) return;
    g.lastLike = now;
    const who = s.likers.get(e.n) || new Set();
    s.likers.set(e.n, who);
    m.on ? who.add(guestId) : who.delete(guestId);
    e.likes = who.size;
    recordLikes(s, e);
    send(ws, { type: 'liked', n: e.n, on: !!m.on });
    return broadcast(s, { type: 'log', log: s.log });
  }
  if (m.type === 'vote') {
    const id = s.nowPlaying?.id;
    if (!s.voteSkip || !id || m.songId !== id || s.skipped === id) return;
    s.votes.add(guestId);
    const connected = [...s.guests.values()].filter((x) => x.ws).length;
    const needed = Math.floor(connected / 2) + 1;
    broadcast(s, { type: 'votes', votes: s.votes.size, needed });
    if (s.votes.size >= needed) {
      s.skipped = id;
      send(s.host, { type: 'skip', songId: id });
    }
    return;
  }
  if (m.type === 'remove') {
    const e = s.log.find((x) => x.n === m.n);
    if (e && s.owners.get(e.n) === guestId) send(s.host, { type: 'remove', n: e.n, songId: e.songId, guestId });
    return;
  }
  if (m.type === 'search') {
    const q = clip(m.q, 80).trim();
    if (q.length < 2) return;
    if (now - g.lastSearch < SEARCH_GAP_MS) return send(ws, { type: 'error', error: 'slow-down', reqId: m.reqId });
    g.lastSearch = now;
    return send(s.host, { type: 'search', guestId, reqId: clip(String(m.reqId ?? ''), 16), q });
  }
  if (m.type === 'add') {
    const songId = clip(m.songId, 200);
    const mode = m.mode === 'next' ? 'next' : 'queue';
    // Only songs the host shared or returned from a search can be added: the
    // page cannot be used to push arbitrary ids at the host's server.
    if (!s.knownIds.has(songId) && !g.offered.has(songId)) {
      return send(ws, { type: 'error', error: 'unknown-song', reqId: m.reqId });
    }
    if (s.maxPerGuest > 0 && g.added >= s.maxPerGuest) {
      return send(ws, { type: 'error', error: 'limit', reqId: m.reqId });
    }
    if (now - g.lastAdd < ADD_GAP_MS) return send(ws, { type: 'error', error: 'slow-down', reqId: m.reqId });
    g.lastAdd = now;
    g.added += 1;
    s.total += 1;
    return send(s.host, { type: 'add', guestId, guestName: g.name, songId, mode });
  }
}

function onHost(ws, m) {
  const s = ws.ctx.session;
  if (m.type === 'results') {
    const g = s.guests.get(clip(m.guestId, 32));
    if (!g) return;
    const songs = (Array.isArray(m.songs) ? m.songs : []).slice(0, 25).map((x) => ({
      id: clip(x?.id, 200),
      title: clip(x?.title, 120),
      artist: clip(x?.artist, 120),
      album: clip(x?.album, 120),
      duration: Number.isFinite(x?.duration) ? Math.round(x.duration) : 0,
    })).filter((x) => x.id && x.title);
    for (const x of songs) {
      if (g.offered.size >= MAX_OFFERED) g.offered.delete(g.offered.values().next().value);
      g.offered.add(x.id);
      if (s.meta.size >= 12000) s.meta.delete(s.meta.keys().next().value);
      s.meta.set(x.id, { title: x.title, artist: x.artist });
    }
    return send(g.ws, { type: 'results', reqId: clip(String(m.reqId ?? ''), 16), songs });
  }
  if (m.type === 'addResult') {
    const g = s.guests.get(clip(m.guestId, 32));
    if (!g) return;
    if (!m.ok) {
      g.added = Math.max(0, g.added - 1);
      s.total = Math.max(0, s.total - 1);
    } else {
      const songId = clip(m.songId, 200);
      s.log.push({ n: ++s.seq, songId, ...s.meta.get(songId), by: g.name || 'A guest', likes: 0 });
      if (s.log.length > 100) s.likers.delete(s.log.shift().n);
      s.owners.set(s.seq, clip(m.guestId, 32));
      send(g.ws, { type: 'mine', n: s.seq });
      broadcast(s, { type: 'log', log: s.log });
    }
    return send(g.ws, {
      type: 'added',
      songId: clip(m.songId, 200),
      ok: !!m.ok,
      reason: clip(m.reason, 60),
      remaining: s.maxPerGuest > 0 ? Math.max(0, s.maxPerGuest - g.added) : null,
    });
  }
  if (m.type === 'tripStart' || m.type === 'tripEnd') {
    return void tripMessage(s, m, send, broadcast).catch((e) => console.error(e.message));
  }
  if (m.type === 'tvAudio') {
    const url = clip(m.url, 2000);
    s.audio = { url: /^https?:\/\//.test(url) ? url : '', position: Number(m.position) || 0, playing: !!m.playing, at: Date.now() };
    return;
  }
  if (m.type === 'state') {
    const brief = (x) => ({ id: clip(x?.id, 200), title: clip(x?.title, 120), artist: clip(x?.artist, 120) });
    const before = s.nowPlaying?.id;
    s.nowPlaying = m.nowPlaying ? brief(m.nowPlaying) : null;
    s.upNext = (Array.isArray(m.upNext) ? m.upNext : []).slice(0, 10).map(brief);
    if (before !== s.nowPlaying?.id) {
      s.votes.clear();
      s.skipped = null;
      recordPlay(s);
    }
    return broadcast(s, { type: 'state', nowPlaying: s.nowPlaying, upNext: s.upNext, votes: s.votes.size, voteSkip: s.voteSkip });
  }
  if (m.type === 'rules') {
    const n = Number(m.maxPerGuest);
    s.maxPerGuest = n > 0 ? Math.min(n, 1000) : 0;
    s.voteSkip = m.voteSkip !== false;
    return broadcast(s, { type: 'state', nowPlaying: s.nowPlaying, upNext: s.upNext, votes: s.votes.size, voteSkip: s.voteSkip });
  }
  if (m.type === 'pending') {
    return send(s.guests.get(clip(m.guestId, 32))?.ws, { type: 'pending', songId: clip(m.songId, 200) });
  }
  if (m.type === 'removed') {
    const g = s.guests.get(clip(m.guestId, 32));
    if (!m.ok) return send(g?.ws, { type: 'error', error: 'too-late' });
    s.log = s.log.filter((e) => e.n !== m.n);
    s.owners.delete(m.n);
    s.likers.delete(m.n);
    if (g) g.added = Math.max(0, g.added - 1);
    return broadcast(s, { type: 'log', log: s.log });
  }
  if (m.type === 'close') return endSession(s, 'host closed');
}

// Heartbeat (proxies like Render's drop idle sockets) and expiry.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25_000).unref();

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) if (now > s.expiresAt) endSession(s, 'expired');
}, 60_000).unref();

server.listen(PORT, () => console.log(`party server on :${PORT}`));
