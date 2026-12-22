// GlowUp Live gift server.
// Listens to a creator's TikTok LIVE (unofficial connection, read only) and forwards each gift
// to the creator's control panel. It also relays the control panel's state to the live link
// (TikTok LIVE Studio): POST /pub/<topic> stores and broadcasts, GET /sub/<topic> is an event stream.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { TikTokLiveConnection, WebcastEvent, ControlEvent, SignConfig } from 'tiktok-live-connector';

const PORT = process.env.PORT || 3000;
// The site itself is served from here too, so the page and the gift server share one address.
const page = files => { for (const f of files) { try { return readFileSync(new URL(f, import.meta.url)); } catch (e) {} } return null; };
const SITE = page(['./index.html', './public/index.html']);
const EFFECTS = page(['./effects.html']); // "אפקטים לייב": big-gift banner for TikTok LIVE Studio
const MAX_ROOMS = +(process.env.MAX_ROOMS || 100);
if (process.env.EULER_API_KEY) SignConfig.apiKey = process.env.EULER_API_KEY;

const rooms = new Map(); // username -> { conn, topics:Set, state, error, gifts, last }
const okUser = u => /^[a-z0-9._]{2,24}$/.test(u);
const okTopic = t => /^glowup[a-z0-9]{6,40}$/.test(t);

// --- relay: topic -> { last, subs:Set<res> } ---
const chans = new Map();
const okChan = c => /^glowup[a-z0-9]{6,40}(-gifts)?$/.test(c);
const chan = c => { let x = chans.get(c); if (!x) { x = { last: null, subs: new Set(), at: Date.now() }; chans.set(c, x); } return x; };
let subCount = 0;
function broadcast(c, text, keep) {
  const x = chan(c); x.at = Date.now();
  if (keep) x.last = text;
  const line = 'data: ' + text.replace(/\n/g, ' ') + '\n\n';
  for (const r of x.subs) r.write(line);
}
function publish(topic, obj) { broadcast(topic + '-gifts', JSON.stringify(obj), false); }
setInterval(() => { // keep streams open through proxies, forget idle channels
  for (const [c, x] of chans) { for (const r of x.subs) r.write(': ping\n\n'); if (!x.subs.size && Date.now() - x.at > 12 * 3600e3) chans.delete(c); }
}, 25e3);

// Count each gift as it arrives. A streak (combo) sends several messages with a growing
// repeatCount, so only the increase since the last message of the same streak is counted.
function giftOf(d, room) {
  const id = String(d.giftId ?? d.gift?.id ?? '');
  const avail = room.conn.availableGifts || [];
  const name = d.gift?.name || d.extendedGiftInfo?.name || d.giftName || d.giftDetails?.giftName
    || (avail.find(g => String(g.id) === id) || {}).name || '';
  const u = d.user || {};
  const who = u.uniqueId || u.displayId || u.nickname || '';
  const key = who + '|' + id + '|' + (d.groupId || '');
  const total = Math.max(+d.repeatCount || 1, 1);
  const prev = room.streaks.get(key) || 0;
  const count = Math.min(total - prev, 50);
  if (+d.repeatEnd) room.streaks.delete(key); else room.streaks.set(key, total);
  if (count <= 0) return null;
  const info = avail.find(g => String(g.id) === id) || {};
  const coins = +(d.giftDetails?.diamondCount ?? d.extendedGiftInfo?.diamond_count ?? info.diamond_count ?? 0) || 0;
  const img = d.giftDetails?.giftImage?.giftPictureUrl || d.extendedGiftInfo?.image?.url_list?.find(x => !/\.heic/i.test(x)) || info.image?.url_list?.find(x => !/\.heic/i.test(x)) || '';
  // Profile picture: TikTok sends a list of addresses in a few shapes; skip HEIC, which browsers can't show.
  const pick = (...imgs) => { for (const im of imgs) { const l = im ? [].concat(im.url || [], im.urls || [], im.mUrls || [], im.url_list || []) : []; const ok = l.find(x => typeof x === 'string' && x.startsWith('https://') && !/\.heic/i.test(x)); if (ok) return ok; } return ''; };
  const any = (...imgs) => { for (const im of imgs) { const l = im ? [].concat(im.url || [], im.urls || [], im.mUrls || [], im.url_list || []) : []; const ok = l.find(x => typeof x === 'string' && x.startsWith('http')); if (ok) return ok; } return ''; };
  const avatar = pick(u.profilePictureMedium, u.profilePicture, u.profilePictureLarge, u.avatarThumb) || any(u.profilePictureMedium, u.profilePicture, u.profilePictureLarge, u.avatarThumb);
  if (!giftOf.seen) giftOf.seen = 0;
  if (giftOf.seen++ < 5) console.log('[avatar-check]', avatar ? avatar.slice(0, 90) : 'NONE', '| user keys:', Object.keys(u).join(','), '| picture keys:', Object.keys(u.profilePicture || {}).join(','));
  return { gift: name || 'מתנה', count, donor: u.nickname || who, coins, img, avatar };
}

async function start(user, topic) {
  const old = rooms.get(user);
  if (old) {
    old.topics.add(topic); old.last = Date.now();
    if (old.state === 'connected' || old.state === 'connecting') return old;
    try { await old.conn.disconnect(); } catch (e) {}
    rooms.delete(user);
  }
  if (rooms.size >= MAX_ROOMS) return { state: 'full' };
  const conn = new TikTokLiveConnection(user, { enableExtendedGiftInfo: true });
  const room = { conn, topics: new Set([topic]), state: 'connecting', error: '', gifts: 0, last: Date.now(), streaks: new Map(), lastGift: '' };
  rooms.set(user, room);
  conn.on(WebcastEvent.GIFT, d => {
    let g; try { g = giftOf(d, room); } catch (e) { console.error('gift parse', e.message); return; }
    if (!g) return;
    room.gifts += g.count; room.last = Date.now(); room.lastGift = g.gift + ' x' + g.count;
    console.log(`[${user}] gift ${g.gift} x${g.count} from ${g.donor}`);
    const msg = { ...g, t: Date.now() };
    for (const t of room.topics) publish(t, msg); // the game and the effects page each have their own topic
  });
  conn.on(WebcastEvent.STREAM_END, () => { room.state = 'ended'; });
  conn.on(ControlEvent.DISCONNECTED, () => { if (room.state === 'connected') room.state = 'disconnected'; });
  try { await conn.connect(); room.state = 'connected'; console.log(`[${user}] connected, room ${conn.roomId}`); }
  catch (e) {
    const msg = String(e?.message || e);
    room.state = /offline|not live|UserOffline/i.test(msg + e?.name) ? 'offline' : 'error';
    room.error = msg.slice(0, 200);
    console.error(`[${user}] connect failed:`, msg);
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
  const m = url.pathname.match(/^\/(pub|sub)\/([a-z0-9-]+)$/);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type' }); return res.end(); }
  if (m) {
    const c = m[2];
    if (!okChan(c)) return send(res, 400, { state: 'bad_request' });
    if (m[1] === 'pub') {
      if (req.method !== 'POST' || c.endsWith('-gifts')) return send(res, 405, { state: 'method' });
      let body = '';
      req.on('data', d => { body += d; if (body.length > 16384) req.destroy(); });
      req.on('end', () => { broadcast(c, body, true); send(res, 200, { ok: true }); });
      return;
    }
    if (subCount >= 1000) return send(res, 503, { state: 'full' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    const x = chan(c); x.subs.add(res); subCount++;
    if (x.last) res.write('data: ' + x.last.replace(/\n/g, ' ') + '\n\n');
    req.on('close', () => { x.subs.delete(res); subCount--; });
    return;
  }
  const user = String(url.searchParams.get('user') || '').trim().replace(/^@/, '').toLowerCase();
  const topic = String(url.searchParams.get('topic') || '');
  if (process.env.DEV_TEST && url.pathname === '/dev/gift') { publish(topic, { gift: url.searchParams.get('gift') || 'Rose', count: +url.searchParams.get('count') || 1, donor: url.searchParams.get('donor') || 'test', coins: +url.searchParams.get('coins') || 0, img: url.searchParams.get('img') || '', avatar: url.searchParams.get('avatar') || '', t: Date.now() }); return send(res, 200, { ok: true }); }
  if ((url.pathname === '/effects' || url.pathname === '/effects.html') && EFFECTS && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(EFFECTS);
  }
  if ((url.pathname === '/' || url.pathname === '/index.html') && SITE && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(SITE);
  }
  if (url.pathname === '/' || url.pathname === '/health') return send(res, 200, { ok: true, rooms: rooms.size, streams: subCount });
  if (!okUser(user) || !okTopic(topic)) return send(res, 400, { state: 'bad_request' });
  if (process.env.DEV_TEST && user === 'devtest' && url.pathname === '/start') return send(res, 200, { state: 'connected', gifts: 0 });
  if (url.pathname === '/start') {
    const r = await start(user, topic);
    return send(res, 200, { state: r.state, error: r.error || '', gifts: r.gifts || 0 });
  }
  if (url.pathname === '/status') {
    const r = rooms.get(user);
    if (r && r.topics.has(topic)) r.last = Date.now();
    return send(res, 200, r && r.topics.has(topic) ? { state: r.state, gifts: r.gifts, lastGift: r.lastGift } : { state: 'idle' });
  }
  if (url.pathname === '/stop') {
    const r = rooms.get(user);
    if (r && r.topics.has(topic)) { r.topics.delete(topic); if (!r.topics.size) { await r.conn.disconnect().catch(() => {}); rooms.delete(user); } }
    return send(res, 200, { state: 'stopped' });
  }
  send(res, 404, { state: 'not_found' });
}).listen(PORT, () => console.log('GlowUp gift server on', PORT));
