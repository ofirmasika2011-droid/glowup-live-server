// Live settings: when the streamer changes something on the GlowUp site, the page open in TikTok LIVE Studio
// picks up the new settings by itself, with no need to copy and paste the link again.
(function(){
  const Q = new URLSearchParams(location.search), t = Q.get('t');
  if(Q.get('show') !== '1' || !t || !/^glowup[a-z0-9]{6,40}$/.test(t)) return;
  const path = location.pathname.replace(/\.html$/, '');
  const key = q => [path, q.get('look') || '', q.get('mode') || '', q.get('ov') || '', q.get('st') === 'bar' ? 'bar' : '', q.get('gv') || ''].join('|'); // which design/window this is
  const norm = q => [...q.entries()].filter(([k]) => k !== 'show').sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : 1)).map(p => p.join('=')).join('&');
  const mine = key(Q), now = norm(Q);
  function apply(m){
    if(!m || !Array.isArray(m.links)) return;
    for(const l of m.links){
      if(!l || l.path !== path || typeof l.q !== 'string') continue;
      const nq = new URLSearchParams(l.q);
      if(nq.get('t') !== t || nq.get('show') !== '1' || key(nq) !== mine) continue;
      if(norm(nq) !== now) location.replace(path + '?' + nq.toString());
      return;
    }
  }
  let es = null;
  const listen = () => { es = new EventSource('/sub/' + t + '-cfg'); es.onmessage = e => { try { apply(JSON.parse(e.data)); } catch(err) {} }; es.onerror = () => { if(es.readyState === EventSource.CLOSED) setTimeout(listen, 5000); }; };
  listen();
})();
