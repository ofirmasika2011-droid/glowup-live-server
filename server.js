// GlowUp Live gift server.
// Listens to a creator's TikTok LIVE (unofficial connection, read only) and forwards each gift
// to the creator's control panel through the ntfy.sh relay topic "<topic>-gifts".
import http from 'node:http';
import { TikTokLiveConnection, WebcastEvent, ControlEvent, SignConfig } from 'tiktok-live-connector';

const PORT = process.env.PORT || 3000;
const RELAY = (process.env.RELAY || 'https://ntfy.sh/').replace(/\/?$/, '/');
const MAX_ROOMS = +(process.env.MAX_ROOMS || 25);
if (process.env.EULER_API_KEY) SignConfig.apiKey = process.env.EULER_API_KEY;

const rooms = new Map(); // username -> { conn, topic, state, error, gifts, last }
const okUser = u => /^[a-z0-9._]{2,24}$/.test(u);
const okTopic = t => /^glowup[a-z0-9]{6,40}$/.test(t);

async function publish(topic, obj) {
  try { await fetch(RELAY + topic + '-gifts', { method: 'POST', body: JSON.stringify(obj) }); }
  catch (e) { console.error('relay', e.message); }
}

function giftOf(d) {
  const name = d.gift?.name || d.extendedGiftInfo?.name || d.giftName || d.giftDetails?.giftName || '';
  const combo = d.gift?.type === 1 || d.giftType === 1 || d.gift?.combo;
  if (combo && !d.repeatEnd) return null; // wait for the end of the streak
  const count = Math.min(Math.max(+d.repeatCount || 1, 1), 50);
  const u = d.user || {};
  return { gift: name, count, donor: u.nickname || u.uniqueId || u.displayId || '' };
}

async function start(user, topic) {
  const old = rooms.get(user);
  if (old) {
    old.topic = topic; old.last = Date.now();
    if (old.state === 'connected' || old.state === 'connecting') return old;
    try { await old.conn.disconnect(); } catch (e) {}
    rooms.delete(user);
  }
  if (rooms.size >= MAX_ROOMS) return { state: 'full' };
  const conn = new TikTokLiveConnection(user, { enableExtendedGiftInfo: true });
  const room = { conn, topic, state: 'connecting', error: '', gifts: 0, last: Date.now() };
  rooms.set(user, room);
  conn.on(WebcastEvent.GIFT, d => {
    const g = giftOf(d); if (!g || !g.gift) return;
    room.gifts += g.count; room.last = Date.now();
    publish(room.topic, { ...g, t: Date.now() });
  });
  conn.on(WebcastEvent.STREAM_END, () => { room.state = 'ended'; });
  conn.on(ControlEvent.DISCONNECTED, () => { if (room.state === 'connected') room.state = 'disconnected'; });
  try { await conn.connect(); room.state = 'connected'; }
  catch (e) {
    const msg = String(e?.message || e);
    room.state = /offline|not live|UserOffline/i.test(msg + e?.name) ? 'offline' : 'error';
    room.error = msg.slice(0, 200);
    rooms.delete(user);
  }
  return room;
}

// Drop rooms nobody asked about for 6 hours.
setInterval(() => {
  for (const [u, r] of rooms) if (Date.now() - r.last > 6 * 3600e3) { r.conn.disconnect().catch(() => {}); rooms.delete(u); }
}, 10 * 60e3);

const send = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(obj));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const user = String(url.searchParams.get('user') || '').trim().replace(/^@/, '').toLowerCase();
  const topic = String(url.searchParams.get('topic') || '');
  if (url.pathname === '/' || url.pathname === '/health') return send(res, 200, { ok: true, rooms: rooms.size });
  if (!okUser(user) || !okTopic(topic)) return send(res, 400, { state: 'bad_request' });
  if (url.pathname === '/start') {
    const r = await start(user, topic);
    return send(res, 200, { state: r.state, error: r.error || '', gifts: r.gifts || 0 });
  }
  if (url.pathname === '/status') {
    const r = rooms.get(user);
    return send(res, 200, r && r.topic === topic ? { state: r.state, gifts: r.gifts } : { state: 'idle' });
  }
  if (url.pathname === '/stop') {
    const r = rooms.get(user);
    if (r && r.topic === topic) { await r.conn.disconnect().catch(() => {}); rooms.delete(user); }
    return send(res, 200, { state: 'stopped' });
  }
  send(res, 404, { state: 'not_found' });
}).listen(PORT, () => console.log('GlowUp gift server on', PORT));
