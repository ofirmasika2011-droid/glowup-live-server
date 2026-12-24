/*SOUNDS START*/
// Donation sounds, made in the browser (no sound files): GlowSound.play(id, volume 0-1)
window.GlowSound = (() => {
  const LIST = [
    ['dingdong', 'דינג דונג'], ['bell', 'פעמון'], ['coins', 'מטבעות'], ['kaching', 'קופה רושמת'], ['magic', 'קסם'],
    ['pop', 'פופ'], ['tada', 'טה־דה!'], ['levelup', 'עליית שלב'], ['laser', 'לייזר'], ['boing', 'בוינג'], ['applause', 'מחיאות כפיים'], ['harp', 'נבל']
  ];
  let ctx = null, last = 0;
  function ac(){
    if(!ctx){ const C = window.AudioContext || window.webkitAudioContext; if(!C) return null; ctx = new C(); }
    if(ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  function tone(c, out, { f = 440, f2 = 0, type = 'sine', t = 0, d = .4, a = .005, v = .5 }){
    const o = c.createOscillator(), g = c.createGain(), s = c.currentTime + t;
    o.type = type; o.frequency.setValueAtTime(f, s); if(f2) o.frequency.exponentialRampToValueAtTime(f2, s + d);
    g.gain.setValueAtTime(0.0001, s); g.gain.exponentialRampToValueAtTime(v, s + a); g.gain.exponentialRampToValueAtTime(0.0001, s + d);
    o.connect(g); g.connect(out); o.start(s); o.stop(s + d + .05);
  }
  function bellTone(c, out, f, t, d, v){ tone(c, out, { f, t, d, v }); tone(c, out, { f: f * 2.76, t, d: d * .5, v: v * .35 }); tone(c, out, { f: f * 5.4, t, d: d * .25, v: v * .15 }); }
  function noise(c, out, { t = 0, d = .1, v = .4, lo = 800, hi = 6000 }){
    const n = Math.floor(c.sampleRate * d), b = c.createBuffer(1, n, c.sampleRate), x = b.getChannelData(0);
    for(let i = 0; i < n; i++) x[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2);
    const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain(), st = c.currentTime + t;
    s.buffer = b; f.type = 'bandpass'; f.frequency.value = Math.sqrt(lo * hi); f.Q.value = .8; g.gain.value = v;
    s.connect(f); f.connect(g); g.connect(out); s.start(st);
  }
  const SOUNDS = {
    dingdong(c, o){ bellTone(c, o, 659, 0, 1.1, .5); bellTone(c, o, 523, .42, 1.4, .5); },
    bell(c, o){ bellTone(c, o, 988, 0, 1.6, .5); },
    coins(c, o){ for(let i = 0; i < 6; i++) tone(c, o, { f: 1800 + Math.random() * 1400, type: 'triangle', t: i * .07 + Math.random() * .03, d: .18, v: .25 }); },
    kaching(c, o){ noise(c, o, { d: .08, v: .5, lo: 2000, hi: 8000 }); bellTone(c, o, 1319, .08, .9, .45); bellTone(c, o, 1760, .14, .9, .3); },
    magic(c, o){ [1047, 1319, 1568, 2093, 2637].forEach((f, i) => tone(c, o, { f, t: i * .06, d: .5, v: .25 })); },
    pop(c, o){ tone(c, o, { f: 700, f2: 140, d: .14, v: .6 }); },
    tada(c, o){ [[523, 659, 784], [523, 659, 784, 1047]].forEach((ch, k) => ch.forEach(f => tone(c, o, { f, type: 'sawtooth', t: k * .18, d: k ? .9 : .15, v: .09 }))); },
    levelup(c, o){ [523, 659, 784, 1047, 1319].forEach((f, i) => tone(c, o, { f, type: 'square', t: i * .07, d: .12, v: .12 })); },
    laser(c, o){ tone(c, o, { f: 1400, f2: 180, type: 'square', d: .3, v: .15 }); },
    boing(c, o){ tone(c, o, { f: 120, f2: 520, type: 'triangle', d: .35, v: .5 }); tone(c, o, { f: 520, f2: 260, type: 'triangle', t: .2, d: .3, v: .3 }); },
    applause(c, o){ for(let i = 0; i < 26; i++) noise(c, o, { t: Math.random() * 1.2, d: .05, v: .35 * (1 - i / 40), lo: 900, hi: 5000 }); },
    harp(c, o){ [392, 494, 587, 784, 988, 1175].forEach((f, i) => tone(c, o, { f, type: 'triangle', t: i * .05, d: .9, v: .2 })); }
  };
  function play(id, vol){
    if(!id || id === 'none' || !SOUNDS[id]) return;
    const now = Date.now(); if(now - last < 220) return; last = now; // a burst of gifts: not a wall of noise
    const c = ac(); if(!c) return;
    const g = c.createGain(); g.gain.value = Math.max(0, Math.min(1, vol == null ? .8 : +vol)); g.connect(c.destination);
    try { SOUNDS[id](c, g); } catch(e) {}
  }
  return { LIST, play, unlock: ac };
})();
/*SOUNDS END*/
