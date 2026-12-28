// Trips and diary. Kept in Supabase when SUPABASE_URL and SUPABASE_KEY are set, otherwise in memory (lost on restart).
import crypto from 'node:crypto';
import express from 'express';
import { fileURLToPath } from 'node:url';

const URL_ = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_KEY || '';
const saved = Boolean(URL_ && KEY);
const mem = { trips: new Map(), notes: [], seq: 0 };
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n).trim() : '');

async function db(path, method = 'GET', body) {
  const headers = { apikey: KEY, 'content-type': 'application/json', prefer: 'resolution=merge-duplicates' };
  if (KEY.startsWith('eyJ')) headers.authorization = `Bearer ${KEY}`;
  const r = await fetch(`${URL_}/rest/v1/${path}`, { method, headers, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`database ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return method === 'GET' ? r.json() : null;
}
export const get = async (id) =>
  saved ? (await db(`trips?id=eq.${encodeURIComponent(id)}`))[0] : mem.trips.get(id);
export const put = async (row) => (saved ? db('trips', 'POST', row) : mem.trips.set(row.id, row));
const notesOf = async (id) =>
  saved ? (await db(`trip_notes?trip=eq.${encodeURIComponent(id)}&order=id`)).map((n) => n.data)
    : mem.notes.filter((n) => n.trip === id).map((n) => n.data);

/** Saves one session's trip in order, so an older write never lands last. */
function save(s) {
  const row = structuredClone(s.trip);
  s.tripWrite = (s.tripWrite || Promise.resolve()).then(() => put(row)).catch((e) => console.error(e.message));
}

export async function tripMessage(s, m, send, broadcast) {
  if (m.type === 'tripStart') {
    const owner = str(m.owner, 80);
    if (owner.length < 16) return;
    await s.tripWrite;
    let row = m.id ? await get(str(m.id, 40)) : null;
    if (row && row.owner !== hash(owner)) row = null;
    if (row?.data.ended && m.resume) return send(s.host, { type: 'trip', id: null });
    if (!row) {
      row = { id: crypto.randomBytes(12).toString('hex'), owner: hash(owner),
        data: { name: str(m.name, 60) || `Trip ${new Date().toISOString().slice(0, 10)}`, started: Date.now(), ended: null, plays: [] } };
    }
    row.data.ended = null;
    s.trip = row;
    save(s);
    recordPlay(s);
  } else if (m.type === 'tripEnd' && s.trip) {
    s.trip.data.ended = Date.now();
    save(s);
    s.trip = null;
  } else return;
  const msg = { type: 'trip', id: s.trip?.id ?? null };
  send(s.host, msg);
  broadcast(s, msg);
}

export function recordPlay(s) {
  const np = s.nowPlaying;
  const plays = s.trip?.data.plays;
  if (!np || !plays || plays.at(-1)?.id === np.id || plays.length >= 1000) return;
  const e = [...s.log].reverse().find((x) => x.songId === np.id);
  plays.push({ id: np.id, title: np.title, artist: np.artist, by: e?.by || '', likes: e?.likes || 0, year: s.meta.get(np.id)?.year || 0, at: Date.now() });
  save(s);
}

/** A heart given while or after the song played. */
export function recordLikes(s, entry) {
  const p = s.trip && [...s.trip.data.plays].reverse().find((x) => x.id === entry.songId);
  if (!p) return;
  p.likes = entry.likes;
  save(s);
}

export function tripRoutes(app) {
  const route = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e.message); res.status(500).json({ error: 'database' }); });
  const owns = (row, req) => row.owner === hash(req.get('x-owner') || '');
  const lastPost = new Map();
  app.get('/trips', (_req, res) => res.sendFile(fileURLToPath(new URL('./public/trips.html', import.meta.url))));
  app.get('/api/trips', route(async (req, res) => {
    const owner = hash(req.get('x-owner') || '');
    const rows = saved ? await db(`trips?owner=eq.${owner}`) : [...mem.trips.values()].filter((r) => r.owner === owner);
    res.json({ saved, trips: rows.map((r) => ({ id: r.id, name: r.data.name, started: r.data.started, songs: r.data.plays.length })).sort((a, b) => b.started - a.started) });
  }));
  app.get('/api/trips/:id', route(async (req, res) => {
    const row = await get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    res.json({ saved, owner: owns(row, req), ...row.data, notes: await notesOf(row.id) });
  }));
  app.post('/api/trips/:id/notes', express.json({ limit: '300kb' }), route(async (req, res) => {
    const row = await get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not-found' });
    if (row.data.ended && !owns(row, req)) return res.status(403).json({ error: 'ended' });
    if (Date.now() - (lastPost.get(req.ip) || 0) < 3000) return res.status(429).json({ error: 'slow-down' });
    lastPost.set(req.ip, Date.now());
    const photo = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(req.body?.photo) ? req.body.photo : '';
    const data = { name: str(req.body?.name, 20) || 'A guest', text: str(req.body?.text, 500), photo, at: Date.now() };
    if (!data.text && !photo) return res.status(400).json({ error: 'empty' });
    const notes = await notesOf(row.id);
    if (notes.length >= 200 || (photo && notes.filter((n) => n.photo).length >= 30)) return res.status(409).json({ error: 'full' });
    if (saved) await db('trip_notes', 'POST', { trip: row.id, data });
    else mem.notes.push({ trip: row.id, data });
    res.json({ ok: true });
  }));
  app.delete('/api/trips/:id', route(async (req, res) => {
    const row = await get(req.params.id);
    if (!row || !owns(row, req)) return res.status(404).json({ error: 'not-found' });
    if (saved) await db(`trips?id=eq.${encodeURIComponent(row.id)}`, 'DELETE');
    else { mem.trips.delete(row.id); mem.notes = mem.notes.filter((n) => n.trip !== row.id); }
    res.json({ ok: true });
  }));
}
