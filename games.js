// Games (rooms in memory, leaderboard in the database) and the AI DJ.
import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { get, put } from './trips.js';

const rooms = new Map();
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n).trim() : '');
const mix = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const letters = (s) => s.normalize('NFD').toUpperCase().replace(/[^A-Z]/g, '');

async function clips(theme) {
  const r = await fetch(`https://itunes.apple.com/search?media=music&entity=song&limit=60&country=IN&term=${encodeURIComponent(theme)}`);
  const seen = new Set();
  return mix((await r.json()).results.filter((x) => x.previewUrl && !seen.has(x.trackName) && seen.add(x.trackName))
    .map((x) => ({ title: x.trackName, artist: x.artistName, url: x.previewUrl })));
}
function deal(g) {
  const song = g.songs[g.round];
  g.options = mix([song.title, ...mix(g.songs.filter((x) => x !== song)).slice(0, 3).map((x) => x.title)]);
  g.answered = new Map(); g.since = Date.now();
}
const turnOf = (g) => [...g.players.keys()][g.turn % (g.players.size || 1)];
function pass(g) { g.turn++; g.since = Date.now(); }
async function finish(g) {
  if (g.over) return;
  g.over = true;
  const row = (await get('board')) || { id: 'board', owner: '-', data: { names: {} } };
  const best = Math.max(0, ...[...g.players.values()].map((p) => p.points));
  for (const p of g.players.values()) {
    const key = '~' + p.name.toLowerCase();
    const e = (row.data.names[key] ||= { name: p.name, wins: 0, points: 0, games: 0 });
    e.games++; e.points += p.points; if (best && p.points === best) e.wins++;
  }
  await put(row);
}
function view(g, player, host) {
  if (g.type === 'anta' && !g.over && g.players.size && Date.now() - g.since > 45000) pass(g);
  const reveal = g.type === 'guess' && g.players.size > 0 && g.answered.size >= g.players.size;
  return {
    type: g.type, over: g.over, round: g.round + 1, rounds: g.songs.length,
    players: [...g.players.values()].map((p) => ({ name: p.name, points: p.points })).sort((a, b) => b.points - a.points),
    ...(g.type === 'guess'
      ? { options: g.options, answered: g.answered.has(player), answer: reveal ? g.songs[g.round].title : null, clip: host ? g.songs[g.round].url : null }
      : { letter: g.letter, turn: g.players.get(turnOf(g))?.name || '', mine: turnOf(g) === player, last: g.last, left: Math.max(0, 45 - Math.round((Date.now() - g.since) / 1000)) }),
  };
}

export function gameRoutes(app, sessions, base) {
  const json = express.json({ limit: '2kb' });
  const route = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e.message); res.status(500).json({ error: 'failed' }); });
  app.get(['/games', '/tv'], (_req, res) => res.sendFile(fileURLToPath(new URL('./public/games.html', import.meta.url))));
  app.get('/api/board', route(async (_req, res) => res.json(Object.values((await get('board'))?.data.names || {}).sort((a, b) => b.wins - a.wins || b.points - a.points).slice(0, 20))));
  app.post('/api/games', json, route(async (req, res) => {
    for (const [c, g] of rooms) if (Date.now() - g.made > 3 * 3600e3) rooms.delete(c);
    if (rooms.size >= 50) return res.status(429).json({ error: 'busy' });
    const type = req.body.type === 'anta' ? 'anta' : 'guess';
    const songs = type === 'guess' ? (await clips(str(req.body.theme, 60) || 'Tamil hits')).slice(0, 8) : [];
    if (type === 'guess' && songs.length < 4) return res.status(404).json({ error: 'no-clips' });
    const code = String(crypto.randomInt(1000, 10000));
    const g = { type, songs, round: 0, players: new Map(), host: crypto.randomUUID(), made: Date.now(), since: Date.now(), turn: 0, letter: 'M', last: '', used: new Set(), over: false };
    if (type === 'guess') deal(g);
    rooms.set(code, g);
    res.json({ code, host: g.host });
  }));
  app.get('/api/games/:code/qr.png', route(async (req, res) => res.type('png').send(await QRCode.toBuffer(`${base(req)}/games#${encodeURIComponent(req.params.code)}`, { width: 300 }))));
  app.get('/api/games/:code', (req, res) => {
    const g = rooms.get(req.params.code);
    if (!g) return res.status(404).json({ error: 'no-room' });
    res.json(view(g, req.query.p, req.get('x-host') === g.host));
  });
  app.post('/api/games/:code', json, route(async (req, res) => {
    const g = rooms.get(req.params.code);
    if (!g) return res.status(404).json({ error: 'no-room' });
    const { action } = req.body, id = str(req.body.p, 40), host = req.get('x-host') === g.host;
    const me = g.players.get(id);
    if (action === 'join' && id && !me && g.players.size < 12) g.players.set(id, { name: str(req.body.name, 20) || 'Player', points: 0 });
    else if (action === 'answer' && me && g.type === 'guess' && !g.answered.has(id) && !g.over) {
      g.answered.set(id, true);
      if (req.body.text === g.songs[g.round].title) me.points += 100 + Math.max(0, 50 - Math.round((Date.now() - g.since) / 500));
    } else if (action === 'song' && me && g.type === 'anta' && turnOf(g) === id && !g.over) {
      const text = str(req.body.text, 80), l = letters(text);
      if (l[0] !== g.letter || g.used.has(l)) return res.status(400).json({ error: l[0] !== g.letter ? 'wrong-letter' : 'used' });
      g.used.add(l); g.last = `${me.name}: ${text}`; g.letter = l.at(-1); me.points += 10; pass(g);
    } else if (action === 'next' && host) {
      if (g.type === 'anta') { pass(g); if (letters(str(req.body.text, 1))) g.letter = letters(req.body.text); }
      else if (g.round + 1 < g.songs.length) { g.round++; deal(g); } else await finish(g);
    } else if (action === 'end' && host) await finish(g);
    res.json(view(g, id, host));
  }));

  const asked = new Map();
  app.post('/api/sessions/:id/dj', json, route(async (req, res) => {
    const s = sessions.get(req.params.id), key = process.env.OPENROUTER_API_KEY;
    if (!s) return res.status(404).json({ error: 'no session' });
    if (!key) return res.status(501).json({ error: 'The AI DJ has no API key yet' });
    if (Date.now() - (asked.get(s.id) || 0) < 20000) return res.status(429).json({ error: 'Wait a few seconds' });
    asked.set(s.id, Date.now());
    const songs = mix([...s.meta]).slice(0, 800);
    const count = Math.min(20, Number(req.body.count) || 10);
    const want = req.body.wake ? `A wake-up set: start calm and get steadily livelier. ${str(req.body.prompt, 200)}` : str(req.body.prompt, 200);
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify({ model: process.env.AI_MODEL || 'openrouter/free', max_tokens: 4000,
        messages: [
          { role: 'system', content: `Pick ${count} songs from the numbered list that fit the request, in play order. Reply with only a JSON array of numbers.` },
          { role: 'user', content: `Request: ${want}\n\n${songs.map(([, m], i) => `${i} ${m.title} - ${m.artist} ${m.year || ''}`).join('\n')}` },
        ] }),
    });
    const body = await r.json().catch(() => ({}));
    const found = String(body.choices?.[0]?.message?.content || '').match(/\[[\d,\s]*\]/g);
    if (!r.ok || !found) {
      console.error(`AI ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
      return res.status(502).json({ error: r.status === 429 ? 'The AI is busy. Try again in a minute' : 'The AI did not answer. Try again' });
    }
    const picks = JSON.parse(found.at(-1));
    res.json({ songs: [...new Set(picks)].map((i) => songs[i]).filter(Boolean).slice(0, count).map(([id, m]) => ({ id, title: m.title, artist: m.artist })) });
  }));
}
