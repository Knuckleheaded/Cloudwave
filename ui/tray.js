// Mini player shown from the tray icon. It only displays what the main window sends (through the
// app shell) and sends back a few fixed commands; everything else happens in the main window.
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const send = (m) => { try { window.ipc.postMessage(m); } catch { /* not in the app shell */ } };
  const PLAY = 'M7.05 3.6a1 1 0 0 1 1.02.03l11.5 7.5a1 1 0 0 1 0 1.74l-11.5 7.5A1 1 0 0 1 6.5 19.5v-15a1 1 0 0 1 .55-.9z';
  const PAUSE = 'M6.7 3.5h2.1a1.2 1.2 0 0 1 1.2 1.2v14.6a1.2 1.2 0 0 1-1.2 1.2H6.7a1.2 1.2 0 0 1-1.2-1.2V4.7a1.2 1.2 0 0 1 1.2-1.2zm8.5 0h2.1a1.2 1.2 0 0 1 1.2 1.2v14.6a1.2 1.2 0 0 1-1.2 1.2h-2.1a1.2 1.2 0 0 1-1.2-1.2V4.7a1.2 1.2 0 0 1 1.2-1.2z';
  const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\))$/i;
  // playing: not paused (button icon); run: audio is actually moving (not buffering)
  let st = { playing: false, run: false, pos: 0, dur: 0, at: 0 }, tick = 0, dragging = false;

  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  function position() {
    let p = st.pos;
    if (st.run && st.at) p += Math.max(0, Date.now() - st.at) / 1000;
    return st.dur > 0 ? Math.min(p, st.dur) : p;
  }
  function paint() {
    if (dragging) return;
    const p = position();
    $('cur').textContent = fmt(p);
    $('dur').textContent = fmt(st.dur);
    $('fill').style.width = (st.dur > 0 ? Math.min(100, (p / st.dur) * 100) : 0) + '%';
  }
  // ticks only while the song moves and the mini player is on screen
  function loop() {
    clearInterval(tick);
    tick = st.run && !document.hidden ? setInterval(paint, 250) : 0;
  }
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  // pinned: the always-on-top mini player (from the player bar), not the tray pop-up. It stays
  // when you click elsewhere, and you move it by dragging any empty part of it.
  let pinned = false;
  window.tray = {
    pin(on) {
      pinned = !!on;
      document.body.classList.toggle('pinned', pinned);
      $('open').title = pinned ? 'Back to the full window' : 'Open Cloudwave';
    },
    set(s) {
      if (!s || typeof s !== 'object') return;
      st = { playing: !!s.playing, run: !!s.run, pos: Math.max(0, num(s.pos)), dur: Math.max(0, num(s.dur)), at: num(s.at) };
      const has = typeof s.title === 'string' && s.title !== '';
      document.body.classList.toggle('empty', !has);
      $('title').textContent = has ? s.title.slice(0, 300) : 'Nothing playing';
      $('artist').textContent = has ? String(s.artist || '').slice(0, 300) : 'Cloudwave';
      $('title').title = has ? s.title.slice(0, 300) : '';
      const art = $('art');
      // pictures only through the app's own image proxy
      if (has && typeof s.art === 'string' && s.art.startsWith('/img?')) { if (art.getAttribute('src') !== s.art) art.src = s.art; }
      else art.removeAttribute('src');
      $('play').querySelector('path').setAttribute('d', st.playing ? PAUSE : PLAY);
      $('play').title = st.playing ? 'Pause' : 'Play';
      if (s.c && typeof s.c === 'object') {
        for (const k of ['bg', 'surface', 'fg', 'dim', 'accent', 'accent2']) {
          const v = typeof s.c[k] === 'string' ? s.c[k].trim() : '';
          if (COLOR.test(v)) document.documentElement.style.setProperty('--' + k, v);
        }
      }
      paint();
      loop();
    },
  };

  for (const id of ['play', 'next', 'prev', 'open', 'exit']) $(id).onclick = () => send(id);

  // seek: click or drag along the bar; the song jumps when you let go
  const bar = $('bar');
  const ratio = (e) => { const r = bar.getBoundingClientRect(); return r.width > 0 ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : 0; };
  const preview = (r) => { $('fill').style.width = r * 100 + '%'; $('cur').textContent = fmt(r * st.dur); };
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !(st.dur > 0)) return;
    dragging = true; bar.classList.add('drag');
    bar.setPointerCapture(e.pointerId);
    preview(ratio(e));
  });
  bar.addEventListener('pointermove', (e) => { if (dragging) preview(ratio(e)); });
  bar.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false; bar.classList.remove('drag');
    const r = ratio(e);
    send('seek:' + r.toFixed(5));
    st.pos = r * st.dur; st.at = Date.now();
    paint();
  });
  bar.addEventListener('lostpointercapture', () => { if (dragging) { dragging = false; bar.classList.remove('drag'); paint(); } });

  document.addEventListener('pointerdown', (e) => {
    if (pinned && e.button === 0 && !e.target.closest('button, .bar')) { e.preventDefault(); send('drag'); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if (!pinned) send('hide'); }
    else if (e.key === ' ' && !e.repeat && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); send('play'); }
  });
  document.addEventListener('visibilitychange', () => { paint(); loop(); });
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  // If Windows didn't let us take the focus, clicking elsewhere can't close the mini player, so it
  // also leaves a moment after the mouse does.
  let leaveT = 0;
  document.documentElement.addEventListener('pointerleave', () => {
    clearTimeout(leaveT);
    leaveT = setTimeout(() => { if (!pinned && !document.hasFocus()) send('hide'); }, 1500);
  });
  document.documentElement.addEventListener('pointerenter', () => clearTimeout(leaveT));
  send('ready');
})();
