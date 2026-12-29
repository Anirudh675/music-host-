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
    .map((x) => ({ title: x.trackName, artist: x.artistName, url: x.previewUrl, year: Number(String(x.releaseDate || '').slice(0, 4)) || 0 })));
}
const TYPES = ['guess', 'anta', 'year', 'hilo', 'reverse', 'lyric'];
const timed = (g) => g.type !== 'anta' && g.type !== 'lyric';
const answerOf = (g) => {
  const x = g.songs[g.round];
  if (g.type === 'year') return String(x.year);
  if (g.type === 'hilo') return x.year > g.songs[g.round - 1].year ? 'Later' : 'Earlier';
  return x.title;
};
function deal(g) {
  const song = g.songs[g.round];
  g.options = g.type === 'hilo' ? ['Earlier', 'Later'] : g.type === 'year' ? null
    : mix([song.title, ...mix(g.songs.filter((x) => x !== song)).slice(0, 3).map((x) => x.title)]);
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
  const reveal = timed(g) && g.players.size > 0 && g.answered.size >= g.players.size;
  return {
    type: g.type, over: g.over, round: g.round + 1, rounds: g.songs.length,
    players: [...g.players.values()].map((p) => ({ name: p.name, points: p.points })).sort((a, b) => b.points - a.points),
    ...(g.type === 'lyric'
      ? { line: g.line?.text || '', turn: g.players.get(turnOf(g))?.name || '', mine: turnOf(g) === player, tried: g.tried?.has(player), last: g.last }
      : timed(g)
      ? { options: g.options, answered: g.answered.has(player), answer: reveal ? answerOf(g) : null, clip: host ? g.songs[g.round].url : null,
          prompt: g.type === 'year' ? `Which year? ${g.songs[g.round].title}` : g.type === 'hilo'
            ? `${g.songs[g.round - 1].title} (${g.songs[g.round - 1].year}). Was ${g.songs[g.round].title} earlier or later?` : '' }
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
    const type = TYPES.includes(req.body.type) ? req.body.type : 'guess';
    const needsSongs = type !== 'anta' && type !== 'lyric';
    let songs = needsSongs ? await clips(str(req.body.theme, 60) || 'Tamil hits') : [];
    if (type === 'year') songs = songs.filter((x) => x.year);
    if (type === 'hilo') songs = songs.filter((x, i) => x.year && songs.findIndex((y) => y.year === x.year) === i);
    songs = songs.slice(0, type === 'hilo' ? 9 : 8);
    if (needsSongs && songs.length < 4) return res.status(404).json({ error: 'no-clips' });
    const code = String(crypto.randomInt(1000, 10000));
    const g = { type, songs, round: 0, players: new Map(), host: crypto.randomUUID(), made: Date.now(), since: Date.now(), turn: 0, letter: 'M', last: '', used: new Set(), over: false };
    if (type === 'hilo') g.round = 1;
    if (needsSongs) deal(g);
    rooms.set(code, g);
    res.json({ code, host: g.host });
  }));
  app.get('/api/games/:code/qr.png', route(async (req, res) => res.type('png').send(await QRCode.toBuffer(`${base(req)}/games#${encodeURIComponent(req.params.code)}`, { width: 300 }))));
  // The clip comes through this server, so the page is allowed to play it backwards.
  app.get('/api/games/:code/clip', route(async (req, res) => {
    const g = rooms.get(req.params.code);
    if (!g || g.type !== 'reverse') return res.status(404).end();
    res.type('audio/mp4').send(Buffer.from(await (await fetch(g.songs[g.round].url)).arrayBuffer()));
  }));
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
    else if (action === 'answer' && me && timed(g) && !g.answered.has(id) && !g.over) {
      g.answered.set(id, true);
      const bonus = Math.max(0, 50 - Math.round((Date.now() - g.since) / 500));
      if (g.type === 'year') {
        const off = Math.abs(Number(req.body.text) - g.songs[g.round].year);
        if (off <= 10) me.points += 100 - off * 10;
      } else if (req.body.text === answerOf(g)) me.points += 100 + bonus;
    } else if (action === 'line' && me && g.type === 'lyric' && turnOf(g) === id && !g.line && !g.over) {
      const text = str(req.body.text, 120), word = letters(str(req.body.word, 40));
      if (!text.includes('_') || !word) return res.status(400).json({ error: 'Put ___ in the line and give the missing word' });
      g.line = { text, word }; g.tried = new Set();
    } else if (action === 'fill' && me && g.type === 'lyric' && g.line && turnOf(g) !== id && !g.tried.has(id) && !g.over) {
      g.tried.add(id);
      const right = letters(str(req.body.text, 40)) === g.line.word;
      if (right) me.points += 100;
      if (right || g.tried.size >= g.players.size - 1) {
        g.last = right ? `${me.name} got it: ${g.line.word}` : `Nobody got it: ${g.line.word}`;
        g.line = null; pass(g);
      }
    } else if (action === 'song' && me && g.type === 'anta' && turnOf(g) === id && !g.over) {
      const text = str(req.body.text, 80), l = letters(text);
      if (l[0] !== g.letter || g.used.has(l)) return res.status(400).json({ error: l[0] !== g.letter ? 'wrong-letter' : 'used' });
      g.used.add(l); g.last = `${me.name}: ${text}`; g.letter = l.at(-1); me.points += 10; pass(g);
    } else if (action === 'next' && host) {
      if (g.type === 'lyric') { g.line = null; pass(g); }
      else if (g.type === 'anta') { pass(g); if (letters(str(req.body.text, 1))) g.letter = letters(req.body.text); }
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
    const songs = mix([...s.meta]).slice(0, 200);
    const count = Math.min(20, Number(req.body.count) || 10);
    const want = req.body.wake ? `A wake-up set: start calm and get steadily livelier. ${str(req.body.prompt, 200)}` : str(req.body.prompt, 200);
    // The free router picks a different model each time, so a bad answer is worth asking again.
    const list = songs.map(([, m], i) => `${i} ${m.title} - ${m.artist} ${m.year || ''}`).join('\n');
    let picks = null, busy = false;
    for (let attempt = 0; attempt < 3 && !picks; attempt++) {
      try {
        const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(75000),
          body: JSON.stringify({ model: process.env.AI_MODEL || 'openrouter/free', max_tokens: 12000, reasoning: { effort: 'low' },
            messages: [{ role: 'user', content: `Pick ${count} songs from the numbered list below that fit this request, in play order: ${want || 'a good mix'}\nAnswer with only the song numbers as a JSON array, for example [4,17,2]. No other words.\n\n${list}` }] }),
        });
        const body = await r.json().catch((e) => ({ error: `reply not read: ${e.message}` }));
        const text = String(body.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '');
        const arrays = text.match(/\[[\s\d,"']*\d[\s\d,"']*\]/g);
        const found = (arrays ? arrays.at(-1) : /^[\s\d,.]+$/.test(text) ? text : '').match(/\d+/g);
        const good = (found || []).map(Number).filter((i) => songs[i]);
        if (good.length) picks = good;
        else {
          busy = r.status === 429;
          console.error(`AI try ${attempt + 1}: ${r.status} ${body.model || ''} ${body.choices?.[0]?.finish_reason || ''} ${JSON.stringify(body.error || text).slice(0, 200)}`);
          if (r.status === 401 || r.status === 402) return res.status(502).json({ error: 'The AI key was refused. Check it on OpenRouter' });
        }
      } catch (e) {
        console.error(`AI try ${attempt + 1}: ${e.message}`);
      }
    }
    if (!picks) return res.status(502).json({ error: busy ? 'The AI is busy. Try again in a minute' : 'The AI did not answer. Try again' });
    res.json({ songs: [...new Set(picks)].map((i) => songs[i]).filter(Boolean).slice(0, count).map(([id, m]) => ({ id, title: m.title, artist: m.artist })) });
  }));
}
