// Pro codes last 20 days: each code is made for one TikTok handle on one day, and works until 20 days after that day.
const PRO_OWNER = '123orange18', PRO_DAYS = 20, DAY = 86400000;
const proNormH = h => String(h||'').trim().replace(/^@/,'').toLowerCase();
const proDay = (t) => Math.floor(((t || Date.now()) + 2 * 3600000) / DAY); // Israel day number
function proHash(t){ let x = 2166136261 >>> 0, y = 5381;
  for(const ch of t){ const c = ch.charCodeAt(0); x = Math.imul(x ^ c, 16777619) >>> 0; y = ((y * 33) ^ c) >>> 0; }
  const AB = 'BCDFGHJKMNPQRSTVWXZ23456789', enc = n => { let o = ''; for(let i=0;i<4;i++){ o += AB[n % AB.length]; n = Math.floor(n / AB.length); } return o; };
  return enc(x) + '-' + enc(y); }
const proCodeFor = (h, day) => proHash('glowup-live:' + proNormH(h) + ':pro20:' + day);
const proClean = c => String(c||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
// → { until } when the code is good now, { expired: true } when it was good but its 20 days are over, else null
function proCheck(h, c){
  const k = proClean(c); if(k.length !== 8) return null;
  const today = proDay();
  for(let d = today + 1; d >= today - 400; d--) if(proCodeFor(h, d).replace('-','') === k){
    const until = (d + PRO_DAYS) * DAY - 2 * 3600000;
    return Date.now() < until ? { until } : { expired: true };
  }
  return null;
}
window.GlowPro = { check: proCheck, owner: h => proNormH(h) === PRO_OWNER };
