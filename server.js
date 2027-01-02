// GlowUp Live gift server.
// Listens to a creator's TikTok LIVE (unofficial connection, read only) and forwards each gift
// to the creator's control panel. It also relays the control panel's state to the live link
// (TikTok LIVE Studio): POST /pub/<topic> stores and broadcasts, GET /sub/<topic> is an event stream.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { TikTokLiveConnection, WebcastEvent, ControlEvent, SignConfig, RoomIdRouteConfig } from 'tiktok-live-connector';
// The paid Euler room lookup always answers 401 for us: skip it, one less request per try
try { RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true; } catch (e) {}
// The last live number we connected to for each user. When TikTok blocks the lookup (403), we try this one.
const knownRooms = new Map();
// After a failed try, wait before asking TikTok again. Many pages asking every second is what gets the server blocked.
const failUntil = new Map();
// Euler answers "Premium Feature" to the by-username route on the free plan: try it only when EULER_BY_USER=1 (a paid plan)
const byUserOk = process.env.EULER_BY_USER === '1';
// Connect by username through Euler (no room lookup at TikTok, which is what TikTok blocks).
// The library only knows "connect to room X", so a fake room "U:<user>" is sent to Euler's by-username route instead.
async function connectByUser(conn, user) {
  const live = conn.apiClients && conn.apiClients.tiktokLive;
  if (!live || !live.anchors || !live.anchors.fetchWebcastURLByUniqueId || !live.rooms) throw new Error('no username route');
  if (!live.rooms.__byUser) {
    const orig = live.rooms.fetchWebcastURL.bind(live.rooms);
    live.rooms.fetchWebcastURL = (roomId, ...rest) => String(roomId).startsWith('U:') ? live.anchors.fetchWebcastURLByUniqueId(String(roomId).slice(2), ...rest) : orig(roomId, ...rest);
    live.rooms.__byUser = true;
  }
  try { conn.options.fetchRoomInfoOnConnect = false; } catch (e) {}
  return conn.connect('U:' + user);
}
const failCount = new Map(); // failed tries in a row per user: the wait grows 30s, 1m, 2m, 4m, then every 5m
let blockedUntil = 0, blockedHits = 0, quotaUntil = 0; // when TikTok blocks the server, everyone waits together (so the block can lift)

const PORT = process.env.PORT || 3000;
// The site itself is served from here too, so the page and the gift server share one address.
const page = files => { for (const f of files) { try { return readFileSync(new URL(f, import.meta.url)); } catch (e) {} } return null; };
const SITE = page(['./index.html', './public/index.html']);
const EFFECTS = page(['./effects.html']); // "אפקטים לייב": big-gift banner for TikTok LIVE Studio
const TOPLIKES = page(['./toplikes.html']); // "טופלייקים": top likers table for TikTok LIVE Studio
const SUBATHON = page(['./subathon.html']); // "טיימר סבאתון": subathon timer
const SOUNDS = page(['./sounds.js']);
const SYNC = page(['./sync.js']); // live settings: overlays pick up changes made on the site // donation sounds shared by the overlays
const BURST = page(['./burst.html']); // live effects, design 3: gift firework
const COINMATCH = page(['./coinmatch.html']); // "קרב תרומות": timed donation race, first place wins
const WHEEL = page(['./wheel.html']); // "גלגל מזל": wheel of fortune
const PLANE = page(['./plane.html']); // paper plane for new followers
const EAT = page(['./eat.html']); const VENDOR = new Map(); const AVA = new Map(); // "אוכל את העולם": the eat-the-world game
const CHAT = page(['./chat.html']); // "צ'אט מוקרא": read-aloud chat
const JAR = page(['./jar.html']); // "צנצנת מתנות": gift jar for TikTok LIVE Studio
const PROJS = page(['./pro.js']); // Pro code check (20 days) for the Pro-only overlays
const SKI = page(['./ski.html']); // "משחק עם הצופים": a flamingo skis down a hill, viewers get in his way
const ALERTS = page(['./alerts.html']);
const FCOUNT = page(['./followcount.html']); // follower counter (in the follower alerts page) // "התראות עוקב": new-follower alert for TikTok LIVE Studio
const MAX_ROOMS = +(process.env.MAX_ROOMS || 100);
if (process.env.EULER_API_KEY) SignConfig.apiKey = process.env.EULER_API_KEY;

const rooms = new Map(); // username -> { conn, topics:Set, state, error, gifts, last }
const okUser = u => /^[a-z0-9._]{2,24}$/.test(u);
const okTopic = t => /^glowup[a-z0-9]{6,40}$/.test(t);

// --- relay: topic -> { last, subs:Set<res> } ---
const chans = new Map();
const okChan = c => /^glowup[a-z0-9]{6,40}(-gifts|-ctl|-state|-week|-cfg|-eatv|-eats)?$/.test(c); // -ctl / -state: the subathon timer's controls and its time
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
// A viewer's profile picture. TikTok sends it under different names (avatarThumb/avatarMedium/avatarLarge
// or profilePicture) and in a few shapes; take the first web address, skipping HEIC, which browsers can't show.
function avatarOf(u) {
  if (!u) return '';
  const all = [];
  const walk = (o, depth) => {
    if (!o || depth > 3) return;
    if (typeof o === 'string') { if (/^https?:\/\//.test(o)) all.push(o); return; }
    if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
    if (typeof o === 'object') for (const k of Object.keys(o)) walk(o[k], depth + 1);
  };
  for (const k of ['avatarMedium', 'avatarLarge', 'avatarThumb', 'avatarJpg', 'profilePictureMedium', 'profilePicture', 'profilePictureLarge', 'avatar_medium', 'avatar_thumb', 'avatar_large']) walk(u[k], 0);
  return all.find(x => x.startsWith('https://') && !/\.heic/i.test(x)) || all.find(x => !/\.heic/i.test(x)) || all[0] || '';
}

// ---------- tik.tools: they find the live and connect to TikTok on their own servers ----------
// When TIKTOOLS_API_KEY is set, every live goes through wss://api.tik.tools, so TikTok blocking this server doesn't matter.
// Their events are turned into the same shapes the TikTok library gives, so the rest of the server stays the same.
const TIKTOOLS_KEY = process.env.TIKTOOLS_API_KEY || '';
class TikToolsConn extends EventEmitter {
  constructor(user) { super(); this.user = user; this.roomId = ''; this.roomInfo = null; this.availableGifts = []; this.options = {}; this.ws = null; this.logged = 0; }
  async fetchRoomInfo() { return this.roomInfo || {}; }
  async disconnect() { try { this.ws && this.ws.close(); } catch (e) {} }
  u(x) { x = x || {}; const pic = x.profilePictureUrl || x.avatar || ''; return { uniqueId: x.uniqueId || '', nickname: x.nickname || x.uniqueId || '', userId: String(x.id || x.userId || x.uniqueId || ''), profilePicture: pic ? { url: [pic] } : (x.profilePicture || undefined) }; }
  handle(ev, d) {
    d = d || {};
    if (this.logged < 12) { this.logged++; console.log(`[${this.user}] tik.tools event ${ev}:`, Object.keys(d).join(',').slice(0, 160)); }
    if (d.roomId && !this.roomId) this.roomId = String(d.roomId);
    switch (ev) {
      case 'gift': {
        const streak = +(d.giftType ?? 1) === 1;
        this.emit(WebcastEvent.GIFT, { giftId: d.giftId, giftName: d.giftName, gift: { name: d.giftName }, groupId: d.groupId || '', repeatCount: +d.repeatCount || 1,
          repeatEnd: streak ? (d.repeatEnd ? 1 : 0) : 1, user: this.u(d.user),
          giftDetails: { giftName: d.giftName, diamondCount: +d.diamondCount || 0, giftImage: { giftPictureUrl: d.giftPictureUrl || d.giftImage || d.image || '' } } });
        break; }
      case 'like': this.emit(WebcastEvent.LIKE, { user: this.u(d.user), count: +d.likeCount || 1, total: +d.totalLikes || +d.totalLikeCount || 0 }); break;
      case 'social': if (/follow/i.test(String(d.action ?? d.displayType ?? ''))) this.emit(WebcastEvent.FOLLOW, { user: this.u(d.user), followCount: +d.followCount || 0 }); break;
      case 'follow': this.emit(WebcastEvent.FOLLOW, { user: this.u(d.user), followCount: +d.followCount || 0 }); break;
      case 'chat': this.emit(WebcastEvent.CHAT, { user: this.u(d.user), comment: String(d.comment ?? d.text ?? '') }); break;
      case 'roomUserSeq': this.emit(WebcastEvent.ROOM_USER, { total: +d.viewerCount || 0 }); break;
      case 'roomInfo': this.roomInfo = d; break;
      case 'streamEnd': case 'liveEnd': this.emit(WebcastEvent.STREAM_END, d); break;
    }
  }
  connect() {
    return new Promise((resolve, reject) => {
      const WS = globalThis.WebSocket; if (!WS) return reject(new Error('no WebSocket in this Node version'));
      const url = `wss://api.tik.tools?uniqueId=${encodeURIComponent(this.user)}&apiKey=${encodeURIComponent(TIKTOOLS_KEY)}`;
      let done = false; const finish = (err) => { if (done) return; done = true; clearTimeout(t); err ? reject(err) : resolve({ roomInfo: this.roomInfo }); };
      const t = setTimeout(() => finish(), 9000); // open and no error for a few seconds: we're in
      const ws = this.ws = new WS(url);
      ws.onmessage = async m => {
        let raw = m.data; if (typeof raw !== 'string') { try { raw = typeof raw.text === 'function' ? await raw.text() : Buffer.from(raw).toString('utf8'); } catch (e) { return; } }
        let j; try { j = JSON.parse(raw); } catch (e) { return; }
        const ev = j.event || j.type || ''; const d = j.data ?? j;
        if (ev === 'error' || j.error) { const msg = String(d?.message || j.error || j.message || 'error'); console.log(`[${this.user}] tik.tools error:`, msg.slice(0, 200)); if (!done) return finish(new Error(/offline|not live|isn't live|not online/i.test(msg) ? 'UserOffline: ' + msg : 'tik.tools: ' + msg)); return; }
        if (ev === 'roomInfo' && d && d.live === false) { if (!done) finish(new Error('UserOffline: Creator is not currently live')); try { ws.close(); } catch (e) {} return; }
        if (!done && /roomInfo|gift|like|chat|member|roomUserSeq|social/.test(ev)) finish();
        this.handle(ev, d);
        if (ev === 'streamEnd' || ev === 'liveEnd') { try { ws.close(); } catch (e) {} }
      };
      ws.onclose = e => { const why = String(e.reason || '').slice(0, 150); if (!done) finish(new Error(`${e.code === 4404 || /not currently live|offline/i.test(why) ? 'UserOffline: ' : ''}tik.tools closed (${e.code}) ${why}`)); else this.emit(ControlEvent.DISCONNECTED); };
      ws.onerror = () => {};
    });
  }
}

// Gift pictures seen in any live (name -> picture and price), so the site's preview can show real TikTok gifts.
const GIFTPICS = new Map();
const TTS = new Map(); // small cache of spoken lines (read-aloud chat)
function rememberGift(name, img, coins) {
  if (!name || !/^https:\/\//.test(img || '') || /\.heic/i.test(img)) return;
  if (!GIFTPICS.has(name) && GIFTPICS.size >= 1500) return;
  GIFTPICS.set(name, { name, img, coins: +coins || 0 });
}
function rememberRoomGifts(conn) {
  try { for (const g of conn.availableGifts || []) rememberGift(g.name, (g.image?.url_list || []).find(x => x.startsWith('https://') && !/\.heic/i.test(x)), g.diamond_count); } catch (e) {}
}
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
  const avatar = pick(u.profilePictureMedium, u.profilePicture, u.profilePictureLarge, u.avatarThumb) || avatarOf(u);
  if (!giftOf.seen) giftOf.seen = 0;
  if (giftOf.seen++ < 5) console.log('[avatar-check]', avatar ? avatar.slice(0, 90) : 'NONE', '| user keys:', Object.keys(u).join(','), '| thumb:', JSON.stringify(u.avatarThumb || u.profilePicture || null).slice(0, 300));
  rememberGift(name, img, coins);
  const pic = img || GIFTPICS.get(name)?.img || ''; // a gift without a picture gets it from TikTok's gift list
  return { gift: name || 'מתנה', count, donor: u.nickname || who, coins, img: pic, avatar, uid: String(u.userId || who || u.nickname || '') };
}

// Finds the creator's name, picture and follower count in TikTok's room info, whatever its shape.
function ownerOf(info, user) {
  const out = { name: '', avatar: '', followers: 0 };
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 7 || seen.has(o)) return;
    seen.add(o);
    const id = String(o.display_id || o.displayId || o.unique_id || o.uniqueId || '').toLowerCase();
    if (id === user && (o.nickname || o.nickName)) {
      out.name = out.name || o.nickname || o.nickName;
      const pics = [o.avatar_thumb, o.avatarThumb, o.avatar_medium, o.avatarMedium, o.profilePicture].filter(Boolean);
      for (const p of pics) { const l = [].concat(p.url_list || [], p.urlList || [], p.url || [], typeof p === 'string' ? p : []); const ok = l.find(x => typeof x === 'string' && x.startsWith('http') && !/\.heic/i.test(x)); if (ok && !out.avatar) out.avatar = ok; }
    }
    const fc = o.follower_count ?? o.followerCount ?? o.follow_info?.follower_count ?? o.followInfo?.followerCount;
    if (fc != null && +fc > out.followers && (id === user || !id)) out.followers = +fc;
    for (const k in o) walk(o[k], depth + 1);
  };
  try { walk(info, 0); } catch (e) {}
  // fallback: the room's own "owner" object, whatever its id looks like
  if (!out.name || !out.avatar) {
    const seen2 = new Set();
    const find = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 6 || seen2.has(o) || (out.name && out.avatar)) return; seen2.add(o);
      const ow = o.owner;
      if (ow && typeof ow === 'object' && (ow.nickname || ow.nickName)) {
        if (!out.name) out.name = ow.nickname || ow.nickName;
        if (!out.avatar) for (const p of [ow.avatar_thumb, ow.avatarThumb, ow.avatar_medium, ow.avatarMedium, ow.avatar_large, ow.avatarLarge].filter(Boolean)) { const l = [].concat(p.url_list || [], p.urlList || [], p.url || [], typeof p === 'string' ? p : []); const ok = l.find(x => typeof x === 'string' && x.startsWith('http') && !/\.heic/i.test(x)); if (ok) { out.avatar = ok; break; } }
        const fc = ow.follow_info?.follower_count ?? ow.followInfo?.followerCount; if (fc != null && +fc > out.followers) out.followers = +fc;
      }
      for (const k in o) find(o[k], depth + 1);
    };
    try { find(info, 0); } catch (e) {}
  }
  return out;
}

const topLikers = room => [...(room.likers || new Map()).values()].sort((a, b) => b.likes - a.likes).slice(0, 10);
// "top donations": who gave the most coins in this live (same shape as the likes table: likes = coins)
const topDonors = room => [...(room.donors || new Map()).values()].sort((a, b) => b.likes - a.likes).slice(0, 10);

// likes tables kept for a few hours, so a dropped or blocked connection doesn't start the table over
const savedLikes = new Map();
const lastManual = new Map(), triesToday = new Map(), TRIES_PER_DAY = 5;
const OWNER_TRIES = { '123orange18': 10 }; // the site owner gets more connect tries a day
const triesFor = u => OWNER_TRIES[String(u).toLowerCase()] || TRIES_PER_DAY; // each user may try to connect 5 times a day (Israel time)
async function start(user, topic, manual) {
  const old = rooms.get(user); let manualLeft = null;
  // a new connection is tried only when someone clicks "חיבור ללייב" on the site (every try uses one of the day's tik.tools sessions)
  if (!old && !manual) return { state: 'idle', error: 'לוחצים על "חיבור ללייב" באתר כדי להתחבר' };
  if (!old && manual) { const lm = lastManual.get(user) || 0; if (Date.now() - lm < 10e3) return { state: 'retry', error: 'רגע, מנסים כבר' }; const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }), tc = triesToday.get(user); const n = tc && tc.day === day ? tc.n : 0; if (n >= triesFor(user)) return { state: 'limit', left: 0, error: `נגמרו ${triesFor(user)} הניסיונות של היום. אפשר לנסות שוב מחר` }; manualLeft = { day, n }; failUntil.delete(user); }
  const wait = failUntil.get(user) || 0;
  const until = TIKTOOLS_KEY ? Math.max(wait, quotaUntil) : Math.max(wait, blockedUntil);
  if (!old && Date.now() < until) return { state: 'retry', error: `מנסים שוב בעוד ${Math.ceil((until - Date.now()) / 1000)} שניות` };
  if (!old && manualLeft) { triesToday.set(user, { day: manualLeft.day, n: manualLeft.n + 1 }); lastManual.set(user, Date.now()); } // count the try only when it really goes out
  let keep = [], keepLikers = null, keepRoom = '', keepDonors = null;
  const sv = savedLikes.get(user); if (sv && Date.now() - sv.t < 6 * 3600000) { keepLikers = sv.likers; keepRoom = sv.roomId; keepDonors = sv.donors || null; }
  if (old) {
    old.topics.add(topic); old.last = Date.now();
    if (old.state === 'connected' || old.state === 'connecting') return old;
    if (TIKTOOLS_KEY && Date.now() < wait) return old; // the live just ended: wait a minute before using another session
    keep = [...old.topics]; // reconnecting: every page that was listening keeps getting messages
    keepLikers = old.likers; keepRoom = old.roomId || ''; keepDonors = old.donors || null; // and the likes table of the same live is kept
    try { await old.conn.disconnect(); } catch (e) {}
    rooms.delete(user);
  }
  if (rooms.size >= MAX_ROOMS) return { state: 'full' };
  const conn = TIKTOOLS_KEY ? new TikToolsConn(user) : new TikTokLiveConnection(user, { enableExtendedGiftInfo: true });
  const room = { conn, topics: new Set([...keep, topic]), state: 'connecting', error: '', gifts: 0, last: Date.now(), streaks: new Map(), lastGift: '' };
  rooms.set(user, room);
  conn.on(WebcastEvent.GIFT, d => {
    let g; try { g = giftOf(d, room); } catch (e) { console.error('gift parse', e.message); return; }
    if (!g) return;
    room.gifts += g.count; room.last = Date.now(); room.lastGift = g.gift + ' x' + g.count;
    console.log(`[${user}] gift ${g.gift} x${g.count} from ${g.donor}`);
    const { uid, ...gg } = g; const msg = { ...gg, t: Date.now() };
    for (const t of room.topics) publish(t, msg); // the game and the effects page each have their own topic
    // top donations table
    if (uid) { const e = room.donors.get(uid) || { name: '', avatar: '', likes: 0 }; e.likes += Math.max(1, g.coins || 1) * g.count; e.name = g.donor || e.name; if (!e.avatar) e.avatar = g.avatar || ''; room.donors.set(uid, e); }
    if (!room.donT) room.donT = setTimeout(() => { room.donT = 0; const dm = { kind: 'donors', top: topDonors(room), t: Date.now() }; for (const t of room.topics) publish(t, dm); }, 400);
  });
  // Likes: keep a table of who sent the most, and send the top 10 out a few times a second.
  room.likers = keepLikers || new Map(); room.roomId = keepRoom; room.donors = keepDonors || new Map();
  conn.on(WebcastEvent.LIKE, d => {
    const u = d.user || {}; const id = String(u.userId || u.uniqueId || u.nickname || ''); if (!id) return;
    // TikTok sends likes in batches; the batch size is `count` (older versions: `likeCount`)
    const n = Math.max(1, Math.min(100000, +d.count || +d.likeCount || 1));
    const e = room.likers.get(id) || { name: '', avatar: '', likes: 0 };
    e.likes += n; e.name = u.nickname || u.uniqueId || e.name; room.likeAdd = (room.likeAdd || 0) + n;
    { const tl = +(d.total ?? d.totalLikeCount ?? 0) || 0; room.totalLikes = tl ? Math.max(tl, room.totalLikes || 0) : (room.totalLikes || 0) + n; } // TikTok's own running total for the live (field is called "total" now)
    if (!e.avatar) e.avatar = avatarOf(u);
    room.likers.set(id, e); room.last = Date.now();
    if (room.likers.size > 5000) { const keep = [...room.likers.entries()].sort((a, b) => b[1].likes - a[1].likes).slice(0, 1000); room.likers = new Map(keep); }
    if (!room.likeT) room.likeT = setTimeout(() => { room.likeT = 0; const msg = { kind: 'likes', top: topLikers(room), add: room.likeAdd || 0, total: room.totalLikes || 0, t: Date.now() }; room.likeAdd = 0; for (const t of room.topics) publish(t, msg); }, 400);
  });

  // New followers in the live. TikTok also sends the creator's follower count with each one.
  conn.on(WebcastEvent.FOLLOW, d => {
    room.follows = (room.follows || 0) + 1; room.last = Date.now();
    const now = +d.followCount || 0; if (now) room.followersNow = now;
    const fu = d.user || {}; const who = fu.nickname || fu.uniqueId || '';
    const avatar = avatarOf(fu);
    console.log(`[${user}] follow from ${who} (followers now ${now || '?'})`);
    room.lastFollower = who;
    const msg = { kind: 'follow', who, handle: fu.uniqueId || '', avatar, followers: room.followersNow || 0, follows: room.follows, t: Date.now() };
    for (const t of room.topics) publish(t, msg);
  });
  // How many are watching now (TikTok sends it every few seconds)
  conn.on(WebcastEvent.ROOM_USER, d => {
    const n = +(d.total ?? d.viewerCount ?? 0); // viewers now ("total"; totalUser counts everyone who ever came) if (!(n >= 0) || n === room.viewers) return;
    room.viewers = n;
    if (!room.viewT) room.viewT = setTimeout(() => { room.viewT = 0; const msg = { kind: 'viewers', n: room.viewers, t: Date.now() }; for (const t of room.topics) publish(t, msg); }, 1500);
  });
  // chat comments, for the read-aloud chat ("צ'אט מוקרא")
  conn.on(WebcastEvent.CHAT, d => {
    const cu = d.user || {}; const text = String(d.comment || '').slice(0, 300); if (!text.trim()) return;
    room.last = Date.now(); room.chats = (room.chats || 0) + 1;
    if (room.chats <= 3) console.log(`[${user}] chat from ${cu.nickname || cu.uniqueId || '?'}: ${text.slice(0, 40)}`);
    const msg = { kind: 'chat', who: cu.nickname || cu.uniqueId || '', handle: cu.uniqueId || '', avatar: avatarOf(cu), text, t: Date.now() };
    for (const t of room.topics) publish(t, msg);
  });
  conn.on(WebcastEvent.STREAM_END, () => { room.state = 'ended'; if (TIKTOOLS_KEY) failUntil.set(user, Date.now() + 60e3); });
  conn.on(ControlEvent.DISCONNECTED, () => { if (room.state === 'connected') room.state = 'disconnected'; });
  try {
    let state;
    try { state = await conn.connect(); }
    catch (e1) {
      if (TIKTOOLS_KEY) throw e1;
      // TikTok refused to say which live this is: try the live we knew from before (the same live after a drop or a restart)
      const k = knownRooms.get(user), m1 = String(e1?.message || e1);
      if (!/Room ID|403|blocked|SIGI/i.test(m1)) throw e1;
      try { if (!byUserOk) throw new Error('by-username needs a paid Euler plan'); console.log(`[${user}] lookup blocked, connecting by username`); state = await connectByUser(conn, user); }
      catch (e2) {
        console.log(`[${user}] by username failed:`, String(e2?.message || e2).split('\n')[0].slice(0, 200));
        if (!(k && Date.now() - k.t < 10 * 3600e3)) throw e1;
        console.log(`[${user}] trying the known room ${k.id}`);
        try { conn.options.fetchRoomInfoOnConnect = false; } catch (e) {}
        state = await conn.connect(k.id);
      }
    }
    room.state = 'connected'; console.log(`[${user}] connected${TIKTOOLS_KEY ? ' via tik.tools' : ''}, room ${conn.roomId}`); failUntil.delete(user); failCount.delete(user); blockedHits = 0;
    if (conn.roomId) knownRooms.set(user, { id: String(conn.roomId), t: Date.now() });
    if (room.roomId && String(conn.roomId) !== room.roomId){ room.likers = new Map(); room.donors = new Map(); } // a new live starts new likes and donations tables
    room.roomId = String(conn.roomId || '');
    rememberRoomGifts(conn); if (!GIFTPICS.size) conn.fetchAvailableGifts?.().then(() => rememberRoomGifts(conn)).catch(() => {});
    const o = ownerOf(state?.roomInfo || conn.roomInfo, user);
    room.owner = o; room.followersBase = o.followers || 0; room.followersNow = o.followers || 0; room.follows = 0;
    { const ri = state?.roomInfo || conn.roomInfo || {}; const uc = +(ri.user_count ?? ri.userCount ?? ri.data?.user_count ?? 0); if (uc) room.viewers = uc; const lc = +(ri.like_count ?? ri.likeCount ?? ri.stats?.like_count ?? 0); if (lc > (room.totalLikes || 0)) room.totalLikes = lc; }
    console.log(`[${user}] owner: ${o.name || '?'} | followers ${o.followers || '?'} | picture ${o.avatar ? 'yes' : 'no'}`);
    // TikTok sometimes leaves out the picture and name at first: ask again a few times
    const fillOwner = async () => { try { const o2 = ownerOf(await conn.fetchRoomInfo(), user); if (o2.name && !room.owner.name) room.owner.name = o2.name; if (o2.avatar && !room.owner.avatar) room.owner.avatar = o2.avatar; if (o2.followers && !room.followersNow) room.followersNow = o2.followers; console.log(`[${user}] owner again: ${room.owner.name || '?'} | picture ${room.owner.avatar ? 'yes' : 'no'}`); } catch (e) { console.log(`[${user}] owner again failed:`, String(e?.message || e).slice(0, 120)); } };
    for (const ms of [3e3, 12e3, 40e3, 90e3]) setTimeout(() => { if (room.state === 'connected' && (!room.owner.name || !room.owner.avatar)) fillOwner(); }, ms);
    // refresh the follower count every 3 minutes, so followers lost show up too
    room.refresh = setInterval(async () => {
      if (room.state !== 'connected') return clearInterval(room.refresh);
      try { const o2 = ownerOf(await conn.fetchRoomInfo(), user); if (o2.followers) { room.followersNow = o2.followers; if (!room.followersBase) room.followersBase = o2.followers; } if (o2.avatar && !room.owner.avatar) room.owner.avatar = o2.avatar; if (o2.name && !room.owner.name) room.owner.name = o2.name; } catch (e) {}
    }, 180e3);
  }
  catch (e) {
    const msg = String(e?.message || e);
    room.state = /offline|not live|UserOffline/i.test(msg + e?.name) ? 'offline' : 'error';
    room.error = msg.slice(0, 200);
    console.error(`[${user}] connect failed:`, msg.split('\n')[0]);
    const blocked = /403|blocked|SIGI|Room ID|Rate Limited|rate_limit/i.test(msg), k = (failCount.get(user) || 0) + 1; failCount.set(user, k);
    const retryS = +((msg.match(/Retry after (\d+)s/i) || [])[1] || 0);
    failUntil.set(user, Date.now() + (TIKTOOLS_KEY ? Math.max(60e3, retryS * 1000) : blocked ? Math.min(300e3, 30e3 * 2 ** (k - 1)) : 15e3)); // wait longer after each failed try (tik.tools: each try is one of the day's sessions)
    if (/4429|Daily Demo Limit|Upgrade Required/i.test(msg)) { quotaUntil = Date.now() + 20 * 60e3; console.log('tik.tools daily limit reached: no new tries for 20 minutes'); }
    if (blocked && ++blockedHits >= 3) { blockedUntil = Date.now() + 120e3; blockedHits = 0; console.log('TikTok is blocking the server: everyone waits 2 minutes'); }
    if (((room.likers && room.likers.size) || (room.donors && room.donors.size))) savedLikes.set(user, { likers: room.likers, donors: room.donors, roomId: room.roomId || '', t: Date.now() });
    rooms.delete(user);
  }
  return room;
}

// Drop rooms nobody asked about for 6 hours.
setInterval(() => {
  for (const [u, r] of rooms) if (Date.now() - r.last > 6 * 3600e3) { clearInterval(r.refresh); r.conn.disconnect().catch(() => {}); rooms.delete(u); }
  for (const [u, v] of savedLikes) if (Date.now() - v.t > 6 * 3600e3) savedLikes.delete(u);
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
      req.on('data', d => { body += d; if (body.length > (c.endsWith('-week') || c.endsWith('-eats') ? 262144 : 16384)) req.destroy(); });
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
  if (process.env.DEV_TEST && url.pathname === '/dev/follow') { publish(topic, { kind: 'follow', who: url.searchParams.get('who') || 'test', handle: url.searchParams.get('who') || '', avatar: url.searchParams.get('avatar') || '', followers: +url.searchParams.get('followers') || 0, follows: +url.searchParams.get('follows') || 1, t: Date.now() }); return send(res, 200, { ok: true }); }
  if (process.env.DEV_TEST && url.pathname === '/dev/likes') { publish(topic, { kind: 'likes', top: [['מסיקה כהן',4538],['Rafael',3407],['roin',1089],['Ilay Fisher',972],['מלך הדג דגיגים',592]].map(([name, likes]) => ({ name, likes, avatar: '' })), add: +url.searchParams.get('n') || 0, t: Date.now() }); return send(res, 200, { ok: true }); }
  if (process.env.DEV_TEST && url.pathname === '/dev/donors') { publish(topic, { kind: 'donors', top: [['Diana',4999],['מסיקה כהן',1200],['roin',299],['Ilay',30],['נועה',5]].map(([name, likes]) => ({ name, likes, avatar: '' })), t: Date.now() }); return send(res, 200, { ok: true }); }
  if (process.env.DEV_TEST && url.pathname === '/dev/viewers') { publish(topic, { kind: 'viewers', n: +url.searchParams.get('n') || 0, t: Date.now() }); return send(res, 200, { ok: true }); }
  if (process.env.DEV_TEST && url.pathname === '/dev/gift') { rememberGift(url.searchParams.get('gift'), url.searchParams.get('img'), url.searchParams.get('coins')); publish(topic, { gift: url.searchParams.get('gift') || 'Rose', count: +url.searchParams.get('count') || 1, donor: url.searchParams.get('donor') || 'test', coins: +url.searchParams.get('coins') || 0, img: url.searchParams.get('img') || '', avatar: url.searchParams.get('avatar') || '', t: Date.now() }); return send(res, 200, { ok: true }); }
  if ((url.pathname === '/subathon' || url.pathname === '/subathon.html') && SUBATHON && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(SUBATHON);
  }
  // the 3D library for the "אוכל את העולם" game, served from this server
  const vm = url.pathname.match(/^\/vendor\/three\/((?:build|examples\/jsm)\/[A-Za-z0-9_\/.-]+\.js)$/);
  const vm2 = url.pathname.match(/^\/vendor\/(three-bvh-csg|three-mesh-bvh)\.js$/);
  if (vm2 && req.method === 'GET') {
    const k = vm2[1]; let f = VENDOR.get(k); if (f === undefined) { f = page(['./node_modules/' + k + '/build/index.module.js']); VENDOR.set(k, f); }
    if (!f) return send(res, 404, { state: 'not_found' });
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=604800', 'access-control-allow-origin': '*' });
    return res.end(f);
  }
  if (vm && req.method === 'GET' && !vm[1].includes('..')) {
    let f = VENDOR.get(vm[1]); if (f === undefined) { f = page(['./node_modules/three/' + vm[1]]); if (VENDOR.size < 300) VENDOR.set(vm[1], f); }
    if (!f) return send(res, 404, { state: 'not_found' });
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=604800', 'access-control-allow-origin': '*' });
    return res.end(f);
  }
  // a viewer's TikTok profile picture, passed through so the 3D game may draw it (TikTok's image hosts only)
  if (url.pathname === '/avatar' && req.method === 'GET') {
    let u; try { u = new URL(url.searchParams.get('u') || ''); } catch (e) { return send(res, 400, { state: 'bad' }); }
    if (u.protocol !== 'https:' || !/(^|\.)(tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|ibyteimg\.com|byteimg\.com|tiktok\.com|muscdn\.com)$/.test(u.hostname)) return send(res, 400, { state: 'bad' });
    const hit = AVA.get(u.href); if (hit) { res.writeHead(200, { 'content-type': hit.t, 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' }); return res.end(hit.b); }
    try {
      const r = await fetch(u.href, { redirect: 'error', signal: AbortSignal.timeout(8000) });
      const t = r.headers.get('content-type') || ''; if (!r.ok || !/^image\/(jpeg|png|webp|gif)/.test(t)) return send(res, 404, { state: 'not_found' });
      const b = Buffer.from(await r.arrayBuffer()); if (b.length > 1500000) return send(res, 413, { state: 'too_big' });
      if (AVA.size > 400) AVA.delete(AVA.keys().next().value); AVA.set(u.href, { b, t });
      res.writeHead(200, { 'content-type': t, 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' }); return res.end(b);
    } catch (e) { return send(res, 404, { state: 'not_found' }); }
  }
  if ((url.pathname === '/eat' || url.pathname === '/eat.html') && EAT && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(EAT);
  }
  // the Adapter font for the LIVE Studio pages
  const fm = url.pathname.match(/^\/fonts\/((?:adapter-(?:400|600|700|800|900|ploni)|fredoka-num|telaviv-num|wozcott|wozcott-num)\.woff2)$/);
  if (fm && req.method === 'GET') {
    const f = page(['./fonts/' + fm[1]]);
    if (!f) return send(res, 404, { state: 'not_found' });
    res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=604800', 'access-control-allow-origin': '*' });
    return res.end(f);
  }
  if (url.pathname === '/sync.js' && SYNC && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(SYNC);
  }
  if (url.pathname === '/sounds.js' && SOUNDS && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(SOUNDS);
  }
  if ((url.pathname === '/burst' || url.pathname === '/burst.html') && BURST && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(BURST);
  }
  if ((url.pathname === '/coinmatch' || url.pathname === '/coinmatch.html') && COINMATCH && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(COINMATCH);
  }
  if ((url.pathname === '/wheel' || url.pathname === '/wheel.html') && WHEEL && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(WHEEL);
  }
  if (process.env.DEV_TEST && url.pathname === '/dev/chat') {
    publish(url.searchParams.get('topic'), { kind: 'chat', who: url.searchParams.get('who') || 'צופה', handle: 'x', avatar: url.searchParams.get('avatar') || '', text: url.searchParams.get('text') || 'שלום', t: Date.now() });
    return send(res, 200, { ok: true });
  }
  if ((url.pathname === '/plane' || url.pathname === '/plane.html') && PLANE && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(PLANE);
  }
  if ((url.pathname === '/chat' || url.pathname === '/chat.html') && CHAT && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(CHAT);
  }
  if ((url.pathname === '/jar' || url.pathname === '/jar.html') && JAR && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(JAR);
  }
  if (url.pathname === '/pro.js' && PROJS && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(PROJS);
  }
  if ((url.pathname === '/ski' || url.pathname === '/ski.html') && SKI && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(SKI);
  }
  if ((url.pathname === '/followcount' || url.pathname === '/followcount.html') && FCOUNT && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(FCOUNT);
  }
  if ((url.pathname === '/alerts' || url.pathname === '/alerts.html') && ALERTS && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(ALERTS);
  }
  if ((url.pathname === '/toplikes' || url.pathname === '/toplikes.html') && TOPLIKES && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(TOPLIKES);
  }
  if ((url.pathname === '/effects' || url.pathname === '/effects.html') && EFFECTS && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(EFFECTS);
  }
  // installing the site as an app on the computer (always loads the newest version)
  const APPFILES = { '/manifest.webmanifest': ['application/manifest+json', 'no-cache'], '/sw.js': ['text/javascript; charset=utf-8', 'no-cache'], '/icon-192.png': ['image/png', 'public, max-age=86400'], '/icon-512.png': ['image/png', 'public, max-age=86400'], '/icon-maskable.png': ['image/png', 'public, max-age=86400'], '/GlowUp-Live.url': ['application/octet-stream', 'no-cache'] };
  if (APPFILES[url.pathname] && req.method === 'GET') {
    const f = page(['.' + url.pathname]); if (!f) return send(res, 404, { error: 'not_found' });
    const [type, cache] = APPFILES[url.pathname], h = { 'content-type': type, 'cache-control': cache };
    if (url.pathname === '/sw.js') h['service-worker-allowed'] = '/';
    if (url.pathname.endsWith('.url')) h['content-disposition'] = 'attachment; filename="GlowUp Live.url"';
    res.writeHead(200, h); return res.end(f);
  }
  if ((url.pathname === '/' || url.pathname === '/index.html') && SITE && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(SITE);
  }
  if (url.pathname === '/' || url.pathname === '/health') return send(res, 200, { ok: true, rooms: rooms.size, streams: subCount });
  // Text to speech for the read-aloud chat: a Hebrew (or English) voice that works on every computer.
  if (url.pathname === '/tts' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').slice(0, 200).trim(), l = url.searchParams.get('l') === 'en' ? 'en' : 'iw';
    if (!q) return send(res, 400, { state: 'bad_request' });
    const key = l + '|' + q, hit = TTS.get(key);
    const out = buf => { res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' }); res.end(buf); };
    if (hit) return out(hit);
    fetch(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${l}&q=${encodeURIComponent(q)}`, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://translate.google.com/' } })
      .then(async r => { if (!r.ok) throw new Error('tts ' + r.status); const buf = Buffer.from(await r.arrayBuffer()); TTS.set(key, buf); if (TTS.size > 150) TTS.delete(TTS.keys().next().value); out(buf); })
      .catch(e => { console.log('[tts] failed:', e.message); send(res, 502, { state: 'tts_failed' }); });
    return;
  }
  if (url.pathname === '/giftpics') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify([...GIFTPICS.values()].sort((a, b) => a.coins - b.coins)));
    return;
  }
  if (!okUser(user) || !okTopic(topic)) return send(res, 400, { state: 'bad_request' });
  if (process.env.DEV_TEST && user === 'devtest' && url.pathname === '/status') return send(res, 200, { state: 'connected', name: 'נועה 🌸', avatar: '', followersNow: 9913, viewers: 57, totalLikes: 1290, lastFollower: 'צופה חדש', follows: 0 });
  if (process.env.DEV_TEST && user === 'devtest' && url.pathname === '/start') return send(res, 200, { state: 'connected', gifts: 0 });
  if (url.pathname === '/start') {
    const r = await start(user, topic, url.searchParams.get('manual') === '1');
    const tc = triesToday.get(user), dd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
    return send(res, 200, { state: r.state, error: r.error || '', gifts: r.gifts || 0, left: Math.max(0, triesFor(user) - (tc && tc.day === dd ? tc.n : 0)) });
  }
  if (url.pathname === '/status') {
    const r = rooms.get(user);
    if (r && r.topics.has(topic)) r.last = Date.now();
    if (!(r && r.topics.has(topic))) return send(res, 200, { state: 'idle' });
    const o = r.owner || {};
    return send(res, 200, { state: r.state, gifts: r.gifts, lastGift: r.lastGift,
      name: o.name || '', avatar: o.avatar || '', followersBase: r.followersBase || 0, followersNow: r.followersNow || 0, viewers: r.viewers || 0, totalLikes: r.totalLikes || 0, lastFollower: r.lastFollower || '', follows: r.follows || 0, chats: r.chats || 0, topDonors: topDonors(r), roomId: r.state === 'connected' ? String(r.conn?.roomId || '') : '', topLikes: topLikers(r) });
  }
  if (url.pathname === '/stop') {
    const r = rooms.get(user);
    if (r && r.topics.has(topic)) { r.topics.delete(topic); if (!r.topics.size) { clearInterval(r.refresh); await r.conn.disconnect().catch(() => {}); if (((r.likers && r.likers.size) || (r.donors && r.donors.size))) savedLikes.set(user, { likers: r.likers, donors: r.donors, roomId: r.roomId || '', t: Date.now() }); rooms.delete(user); } }
    return send(res, 200, { state: 'stopped' });
  }
  send(res, 404, { state: 'not_found' });
}).listen(PORT, () => console.log('GlowUp gift server on', PORT));

// Load TikTok's gift list (names, prices, pictures) once the server starts, so the site can show real gift
// pictures even before anyone goes live. Lives fill in more as they happen.
async function preloadGifts() {
  if (process.env.DEV_TEST || GIFTPICS.size >= 20) return;
  try {
    const c = new TikTokLiveConnection('tiktok');
    const list = await c.fetchAvailableGifts('').catch(() => null) || await c.fetchAvailableGifts('7000000000000000000').catch(() => null) || [];
    let n = 0;
    for (const g of list) { const before = GIFTPICS.size; rememberGift(g.name, (g.image?.url_list || []).find(x => x.startsWith('https://') && !/\.heic/i.test(x)), g.diamond_count); if (GIFTPICS.size > before) n++; }
    console.log('[gifts] preloaded', n, 'gift pictures from TikTok');
  } catch (e) { console.log('[gifts] preload failed:', e.message); }
}
setTimeout(preloadGifts, 3000);
setInterval(preloadGifts, 6 * 60 * 60 * 1000);
