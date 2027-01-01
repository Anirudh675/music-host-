// Home Radio at /radio. Needs MUSIC_URL, MUSIC_USER, MUSIC_PASS and RADIO_PASSWORD.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const { MUSIC_URL = '', MUSIC_USER, MUSIC_PASS, RADIO_PASSWORD, OPENROUTER_API_KEY, GENRE, STATION = 'Home Radio' } = process.env;

function api(method, params = {}) {
  const s = crypto.randomBytes(6).toString('hex');
  const t = crypto.createHash('md5').update(MUSIC_PASS + s).digest('hex');
  return `${MUSIC_URL.replace(/\/+$/, '')}/rest/${method}?${new URLSearchParams({ u: MUSIC_USER, t, s, v: '1.16.1', c: 'home-radio', f: 'json', ...params })}`;
}

async function hostLine(song) {
  const plain = `You're listening to ${STATION}. Here is ${song.title}${song.artist ? ' by ' + song.artist : ''}.`;
  if (!OPENROUTER_API_KEY) return plain;
  try {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { authorization: `Bearer ${OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.AI_MODEL || 'openrouter/free', max_tokens: 2000, reasoning: { effort: 'low' },
        messages: [{ role: 'user', content: `You are a warm radio host on ${STATION}. In one short sentence, introduce the song "${song.title}" by ${song.artist}. Do not invent facts or quote lyrics. Reply with the sentence only.` }] }),
    });
    const text = (await r.json()).choices?.[0]?.message?.content?.trim();
    return text && text.length < 250 ? text : plain;
  } catch { return plain; }
}

/** The host's line as lifelike speech, or null to let the device read it instead. */
async function speak(text) {
  if (!OPENROUTER_API_KEY) return null;
  const { TTS_MODEL = 'fish-audio/s3-pro:free', TTS_VOICE } = process.env;
  try {
    const r = await fetch('https://openrouter.ai/api/v1/audio/speech', {
      method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { authorization: `Bearer ${OPENROUTER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: TTS_MODEL, input: text, response_format: 'mp3', ...(TTS_VOICE && { voice: TTS_VOICE }) }),
    });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    console.error(`TTS ${r.status} ${(await r.text()).slice(0, 300)}`);
  } catch (e) { console.error(`TTS ${e.message}`); }
  return null;
}

let queue = [], current = null, turning = null;
async function advance() {
  if (queue.length < 2) {
    const r = await (await fetch(api('getRandomSongs', { size: 50, ...(GENRE && { genre: GENRE }) }))).json();
    const res = r['subsonic-response'];
    if (res.status !== 'ok') throw new Error(res.error?.message || 'music server refused');
    queue.push(...(res.randomSongs?.song || []));
  }
  const song = queue.shift();
  if (!song) throw new Error('no songs found');
  const line = await hostLine(song);
  const voice = await speak(line);
  current = { song, line, voice, started: Date.now(), ends: Date.now() + (song.duration || 200) * 1000 + 9000 };
}
async function now() {
  if (!current || Date.now() >= current.ends) await (turning ||= advance().finally(() => (turning = null)));
  const { song, line, voice, started } = current;
  // The first nine seconds of each slot belong to the host.
  return { station: STATION, id: song.id, title: song.title, artist: song.artist || '', line, at: (Date.now() - started) / 1000 - 9, voice: Boolean(voice), next: queue[0]?.title || '' };
}

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Home Radio</title>
<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:linear-gradient(160deg,#2a1466,#0b0b0b);color:#fff;font:20px system-ui,sans-serif;text-align:center;padding:20px}
img{width:320px;height:320px;max-width:70vw;border-radius:18px;background:#222;box-shadow:18px 26px 50px #000c;transform:perspective(800px) rotateX(8deg) rotateY(-12deg)}button{margin-top:20px;padding:16px 40px;border:0;border-radius:40px;background:#7c4dff;color:#fff;font:inherit}</style>
<h2 id="s">Home Radio</h2><img id="c" alt=""><h1 id="t"></h1><p id="a"></p><p id="l"></p><small id="n"></small><button id="b" autofocus>Tune in</button>
<script>
var on=false,id='',audio=new Audio(),host=new Audio(),d;
function $(i){return document.getElementById(i)}
function say(x){if(window.speechSynthesis){speechSynthesis.cancel();speechSynthesis.speak(new SpeechSynthesisUtterance(x))}}
function sync(){
  if(!on||!d||d.at<0)return;
  if(audio.getAttribute('data-id')!==d.id){audio.setAttribute('data-id',d.id);audio.src='/radio/stream?id='+encodeURIComponent(d.id);var at=d.at;audio.onloadedmetadata=function(){if(at>4)try{audio.currentTime=at}catch(e){}};audio.play()}
  else if(audio.paused&&!audio.ended)audio.play();
}
function poll(){fetch('/radio/now').then(function(r){return r.json()}).then(function(j){
  if(j.error){$('l').textContent=j.error;return}
  d=j;$('s').textContent=j.station;$('t').textContent=j.title;$('a').textContent=j.artist;$('l').textContent=j.line;$('n').textContent=j.next?'Next: '+j.next:'';
  if(j.id!==id){id=j.id;$('c').src='/radio/cover?id='+encodeURIComponent(j.id);if(on){audio.pause();if(j.voice){host.src='/radio/voice?n='+encodeURIComponent(j.id);var p=host.play();if(p&&p.catch)p.catch(function(){say(j.line)})}else say(j.line)}}
  sync();
}).catch(function(){}).then(function(){setTimeout(poll,2000)})}
$('b').onclick=function(){on=!on;$('b').textContent=on?'Stop':'Tune in';if(on){audio.play();sync()}else{audio.pause();host.pause();if(window.speechSynthesis)speechSynthesis.cancel()}};
poll();
</script>`;

const hash = (v) => crypto.createHash('sha256').update(v).digest();
let failures = 0;
setInterval(() => (failures = 0), 10 * 60e3).unref();

export function radioRoutes(app) {
  app.use('/radio', async (req, res) => {
    if (!MUSIC_URL || !MUSIC_USER || !MUSIC_PASS || !RADIO_PASSWORD) return res.status(503).send('The radio is not set up yet');
    // Any user name; the password is what counts.
    const sent = Buffer.from((req.get('authorization') || '').split(' ')[1] || '', 'base64').toString();
    const pass = sent.slice(sent.indexOf(':') + 1);
    if (failures > 30) return res.status(429).send('Too many wrong passwords. Try later');
    if (!sent || !crypto.timingSafeEqual(hash(pass), hash(RADIO_PASSWORD))) {
      if (sent) failures++;
      return res.set('www-authenticate', 'Basic realm="Home Radio"').status(401).send('Password needed');
    }
  try {
    if (req.path === '/voice') return current?.voice ? res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(current.voice) : res.writeHead(404).end();
    if (req.path === '/') return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
    if (req.path === '/now') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await now()));
    if (req.path === '/stream' || req.path === '/cover') {
      const id = String(req.query.id || '');
      const r = await fetch(req.path === '/stream' ? api('stream', { id, format: 'mp3', maxBitRate: 128 }) : api('getCoverArt', { id, size: 600 }),
        { headers: req.headers.range ? { range: req.headers.range } : {} });
      const head = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers.get(h)) head[h] = r.headers.get(h);
      res.writeHead(r.status, head);
      const body = Readable.fromWeb(r.body);
      res.on('close', () => body.destroy());
      return body.on('error', () => res.destroy()).pipe(res);
    }
    res.writeHead(404).end();
  } catch (e) {
    console.error(e.message);
    if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Cannot reach the music server' }));
  }
  });
}
