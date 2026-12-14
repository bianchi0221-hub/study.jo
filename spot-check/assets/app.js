/* ════════════════════════════════════════════════
   스팟체크 · 체크인 위치 공유
   - 방 코드 + 방 비밀번호 → SHA-256(토픽) / PBKDF2-SHA256(AES-GCM 키)
   - 위치는 브라우저에서 암호화한 뒤에만 ntfy.sh 로 올라간다
   ════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* ── 라이브 점검용 오류 수집 ─────────────────── */
  window.__spotErrors = [];
  addEventListener('error', (e) => window.__spotErrors.push('error: ' + (e.message || e.error || '')));
  addEventListener('unhandledrejection', (e) => window.__spotErrors.push('rejection: ' + ((e.reason && e.reason.message) || e.reason)));

  const NTFY = 'https://ntfy.sh';
  const PBKDF2_ITER = 150000;
  const AAD = 'spotcheck.msg.v1';
  const CACHE_H = 12;                     // ntfy.sh 캐시 보관 시간(시간)
  const POLL_MS = 25000;                  // 자동 새로고침
  const AUTO_GAP_MS = 3 * 60 * 1000;      // 이만큼 지났으면 열 때 자동 체크인
  const STALE_MS = 2 * 60 * 60 * 1000;    // 2시간 넘은 핀은 흐리게

  const EMOJIS = ['🙂', '😎', '🐱', '🐶', '🐻', '🦊', '🐰', '🐼', '🍀', '⭐', '🔥', '🌈', '🎧', '🎸', '⚽', '🚀', '🍙', '🧃', '👾', '💚'];

  const LS = {
    room: 'spotcheck.room.v1',
    device: 'spotcheck.device.v1',
    auto: 'spotcheck.auto.v1',
    last: 'spotcheck.last.v1',
    mute: 'spotcheck.mute.v1'
  };

  const $ = (id) => document.getElementById(id);
  const TEE = (s) => new TextEncoder().encode(s);
  const TD = new TextDecoder();

  const S = {
    cfg: null,            // {code, pass, name, emoji}
    topic: '', key: null,
    me: null,             // {id}
    recs: new Map(),      // id -> record {t,id,n,e,la,ln,ac,at,time}
    myPos: null,          // {lat,lng,acc,ts}
    lastCheckin: 0,
    auto: true,
    muteUntil: 0,
    online: null, lastPoll: 0, polling: false, fails: 0,
    pendingFail: false,
    map: null, tiles: null, tileErrors: 0, tileFallback: false,
    layerMe: null, layerFriends: null,
    picking: false,
    mapCentered: false,
    watchId: null,
    booted: false,
    emoji: EMOJIS[0],
    setEmoji: EMOJIS[0]
  };

  /* ── 작은 도구들 ─────────────────────────────── */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function normCode(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ''); }
  function hexOf(buf) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
  function b64(bytes) {
    let s = '';
    const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s);
  }
  function unb64(str) {
    const bin = atob(String(str));
    const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
  function round5(n) { return Math.round(Number(n) * 1e5) / 1e5; }

  function ago(ms) {
    if (!ms) return '기록 없음';
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return '방금 전';
    const m = Math.floor(s / 60);
    if (m < 60) return m + '분 전';
    const h = Math.floor(m / 60);
    if (h < 24) return h + '시간 전';
    return Math.floor(h / 24) + '일 전';
  }
  function clockOf(ms) {
    const d = new Date(ms || Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }
  function distText(m) {
    if (m == null || !isFinite(m)) return null;
    if (m < 1000) return (m < 100 ? Math.round(m) : Math.round(m / 10) * 10) + 'm';
    return (m / 1000).toFixed(m < 10000 ? 1 : 0) + 'km';
  }
  function haversine(a, b) {
    if (!a || !b) return null;
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const la1 = a.lat * rad, la2 = b.lat * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function toast(msg, kind) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 2600);
  }

  /* ── 암호화 ─────────────────────────────────── */
  async function deriveRoom(code, pass) {
    const c = normCode(code);
    const th = await crypto.subtle.digest('SHA-256', TEE('spotcheck.topic.v1|' + c + '\u0000' + pass));
    const topic = 'sc' + hexOf(th).slice(0, 30);
    const base = await crypto.subtle.importKey('raw', TEE(pass), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: TEE('spotcheck.key.v1|' + c), iterations: PBKDF2_ITER, hash: 'SHA-256' },
      base, 256
    );
    const key = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { topic, key, code: c };
  }
  async function seal(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: TEE(AAD) }, key, TEE(JSON.stringify(obj)));
    return b64(iv) + '.' + b64(new Uint8Array(ct));
  }
  async function unseal(key, str) {
    const parts = String(str).split('.');
    if (parts.length !== 2) throw new Error('bad-envelope');
    const iv = unb64(parts[0]), ct = unb64(parts[1]);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: TEE(AAD) }, key, ct);
    return JSON.parse(TD.decode(pt));
  }

  /* ── 서버 (ntfy.sh) ─────────────────────────── */
  async function publish(rec) {
    if (!S.key || !S.topic) throw new Error('not-ready');
    const body = { topic: S.topic, message: await seal(S.key, rec), cache: 'yes' };
    const res = await fetch(NTFY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store'
    });
    if (res.status === 429) throw new Error('rate-limit');
    if (!res.ok) throw new Error('http-' + res.status);
    return res.json();
  }

  async function pollServer() {
    if (!S.key || !S.topic) return 0;
    const url = NTFY + '/' + encodeURIComponent(S.topic) + '/json?poll=1&since=' + CACHE_H + 'h';
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('http-' + res.status);
    const text = await res.text();
    const lines = text.split('\n');
    const cutoff = Date.now() - CACHE_H * 3600 * 1000;
    let fresh = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch (e) { continue; }
      if (!m || m.event !== 'message' || !m.message) continue;
      let rec;
      try { rec = await unseal(S.key, m.message); } catch (e) { continue; }
      if (!rec || !rec.id) continue;
      rec.time = (Number(m.time) || Math.floor(Date.now() / 1000)) * 1000;
      const prev = S.recs.get(rec.id);
      if (prev && prev.time > rec.time) continue;
      if (!prev) fresh++;
      S.recs.set(rec.id, rec);
    }
    // 12시간 지난 로컬 기록 정리
    S.recs.forEach((r, id) => { if (r.time && r.time < cutoff) S.recs.delete(id); });
    return fresh;
  }

  /* ── 저장소 ─────────────────────────────────── */
  function deviceId() {
    let id = localStorage.getItem(LS.device);
    if (!id) {
      const a = crypto.getRandomValues(new Uint8Array(8));
      id = hexOf(a);
      localStorage.setItem(LS.device, id);
    }
    return id;
  }
  function saveCfg() {
    try { localStorage.setItem(LS.room, JSON.stringify(S.cfg)); } catch (e) {}
  }
  function loadCfg() {
    try {
      const raw = localStorage.getItem(LS.room);
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || !c.code || !c.pass || !c.name) return null;
      return c;
    } catch (e) { return null; }
  }
  function clearCfg() { try { localStorage.removeItem(LS.room); localStorage.removeItem(LS.last); } catch (e) {} }
  function saveLast(t) { try { localStorage.setItem(LS.last, String(t || 0)); } catch (e) {} }
  function loadLast() { const v = Number(localStorage.getItem(LS.last) || 0); return isFinite(v) ? v : 0; }
  function loadAuto() { return localStorage.getItem(LS.auto) !== '0'; }
  function saveAuto(v) { try { localStorage.setItem(LS.auto, v ? '1' : '0'); } catch (e) {} }
  function saveMute(t) { S.muteUntil = t || 0; try { localStorage.setItem(LS.mute, String(S.muteUntil)); } catch (e) {} }
  function canAutoCheckin() { return S.auto && Date.now() >= (S.muteUntil || 0); }

  /* ── 배너 ───────────────────────────────────── */
  function showBanner(key, text, kind, action) {
    const el = $('banner');
    el.className = 'banner' + (kind === 'bad' ? ' bad' : '');
    $('bannerText').innerHTML = text;
    const btn = $('bannerAction');
    if (action) { btn.textContent = action.label; btn.hidden = false; btn.onclick = action.run; }
    else { btn.hidden = true; btn.onclick = null; }
    el.hidden = false;
    S.bannerKey = key;
  }
  function hideBanner(key) {
    if (key && S.bannerKey !== key) return;
    $('banner').hidden = true;
    S.bannerKey = null;
  }

  /* ── 확인 모달 ──────────────────────────────── */
  let confirmResolve = null;
  function confirmDialog(o) {
    $('confirmIcon').textContent = o.icon || '📍';
    $('confirmIcon').className = 'modal-ico' + (o.danger ? ' danger' : '');
    $('confirmTitle').textContent = o.title || '확인';
    $('confirmSub').textContent = o.sub || '';
    $('confirmText').textContent = o.text || '';
    const ok = $('confirmOk');
    ok.textContent = o.ok || '확인';
    ok.className = 'primary-btn' + (o.danger ? ' danger' : '');
    $('modalConfirm').hidden = false;
    return new Promise((resolve) => { confirmResolve = resolve; });
  }
  function closeConfirm(v) {
    $('modalConfirm').hidden = true;
    if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(v); }
  }

  /* ── 지도 ───────────────────────────────────── */
  function initMap() {
    if (S.map || typeof L === 'undefined') return;
    const hasGps = !!(S.myPos);
    S.map = L.map('map', {
      zoomControl: false,
      attributionControl: true,
      worldCopyJump: true,
      center: hasGps ? [S.myPos.lat, S.myPos.lng] : [37.5665, 126.978],
      zoom: hasGps ? 15 : 12
    });
    S.tiles = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 18,
      maxNativeZoom: 16,   // Esri 다크 그레이 기본 지도는 16레벨까지 — 그 위는 확대해서 쓴다(빈 타일 방지)
      attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors'
    });
    S.tiles.on('tileerror', onTileError);
    S.tiles.addTo(S.map);
    S.layerMe = L.layerGroup().addTo(S.map);
    S.layerFriends = L.layerGroup().addTo(S.map);
    S.map.on('click', onMapClick);
    setTimeout(() => { if (S.map) S.map.invalidateSize(); }, 120);
    setTimeout(() => { if (S.map) S.map.invalidateSize(); }, 600);
  }

  function onTileError() {
    S.tileErrors++;
    if (S.tileErrors === 5 && !S.tileFallback && S.map) {
      S.tileFallback = true;
      try {
        S.map.removeLayer(S.tiles);
        S.tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 18,
          maxNativeZoom: 19,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        });
        S.tiles.addTo(S.map);
        toast('지도 배경을 기본 지도로 바꿨어요', 'warn');
      } catch (e) {}
    }
  }

  function myLatLng() {
    if (S.myPos) return { lat: S.myPos.lat, lng: S.myPos.lng };
    const me = S.recs.get(S.me && S.me.id);
    if (me && me.t === 'pos' && typeof me.la === 'number') return { lat: me.la, lng: me.ln };
    return null;
  }

  function friendIcon(f) {
    const old = Date.now() - (f.time || 0) > STALE_MS;
    return L.divIcon({
      className: 'spot-pin',
      iconSize: [80, 56],
      iconAnchor: [40, 52],
      popupAnchor: [0, -48],
      html: '<div class="pinwrap' + (old ? ' dim' : '') + '">' +
        '<div class="pinbubble' + (old ? ' old' : '') + '"><span>' + esc(f.e || '🙂') + '</span></div>' +
        '<div class="pinname">' + esc(f.n || '?') + '</div></div>'
    });
  }
  function meIcon() {
    return L.divIcon({ className: 'spot-pin', iconSize: [24, 24], iconAnchor: [12, 12], html: '<div class="me-dot"><i></i></div>' });
  }

  function renderMap() {
    if (!S.map || !S.layerMe || !S.layerFriends) return;
    S.layerMe.clearLayers();
    S.layerFriends.clearLayers();

    const mine = myLatLng();
    if (mine) {
      if (S.myPos && S.myPos.acc > 0) {
        L.circle([mine.lat, mine.lng], {
          radius: Math.min(S.myPos.acc, 2000), color: '#60a5fa', weight: 1, opacity: 0.45,
          fillColor: '#60a5fa', fillOpacity: 0.08, interactive: false
        }).addTo(S.layerMe);
      }
      L.marker([mine.lat, mine.lng], { icon: meIcon(), keyboard: false, zIndexOffset: 400 })
        .bindPopup('<div class="pop-name">내 위치</div><div class="pop-line">' +
          (S.myPos ? '지금 이 기기가 보고 있는 자리' : '마지막으로 찍은 자리') +
          (S.myPos && S.myPos.acc ? ' · 정확도 ±' + S.myPos.acc + 'm' : '') + '</div>')
        .addTo(S.layerMe);
    }

    const mineLL = mine;
    friends().forEach((f) => {
      if (typeof f.la !== 'number') return;
      const d = haversine(mineLL, { lat: f.la, lng: f.ln });
      const dt = distText(d);
      const mk = L.marker([f.la, f.ln], { icon: friendIcon(f), keyboard: false, riseOnHover: true });
      mk.bindPopup(
        '<div class="pop-name">' + esc(f.e || '🙂') + ' ' + esc(f.n || '?') + '</div>' +
        '<div class="pop-line">' + ago(f.time) + ' 기록' + (f.ac ? ' · 정확도 ±' + Math.round(f.ac) + 'm' : '') + '</div>' +
        (dt ? '<div class="pop-line">나와 <b>' + dt + '</b></div>' : '') +
        '<div class="pop-line"><a href="https://www.google.com/maps/dir/?api=1&destination=' + f.la + ',' + f.ln +
        '" target="_blank" rel="noopener" style="color:#9cc4f5;font-weight:700">길찾기 열기</a></div>',
        { maxWidth: 210, autoPan: true, autoPanPadding: [18, 18], closeButton: true }
      );
      mk.addTo(S.layerFriends);
    });
  }

  function fitAll() {
    if (!S.map) return;
    const pts = [];
    const mine = myLatLng();
    if (mine) pts.push([mine.lat, mine.lng]);
    friends().forEach((f) => { if (typeof f.la === 'number') pts.push([f.la, f.ln]); });
    if (!pts.length) return;
    if (pts.length === 1) { S.map.setView(pts[0], 16); return; }
    S.map.fitBounds(L.latLngBounds(pts).pad(0.28), { maxZoom: 17 });
  }

  function centerMe() {
    const mine = myLatLng();
    if (!S.map) return;
    if (!mine) { toast('아직 내 위치가 없어요', 'warn'); return; }
    S.map.setView([mine.lat, mine.lng], Math.max(S.map.getZoom(), 15));
  }

  function focusFriend(id) {
    const f = S.recs.get(id);
    if (!f || typeof f.la !== 'number' || !S.map) return;
    S.map.setView([f.la, f.ln], Math.max(S.map.getZoom(), 16));
    const found = [];
    S.layerFriends.eachLayer((m) => {
      const ll = m.getLatLng();
      if (Math.abs(ll.lat - f.la) < 1e-9 && Math.abs(ll.lng - f.ln) < 1e-9) found.push(m);
    });
    if (found[0]) found[0].openPopup();
  }

  /* ── 화면 그리기 ────────────────────────────── */
  function myRecord() { return S.me ? S.recs.get(S.me.id) : null; }

  function friends() {
    const out = [];
    S.recs.forEach((r, id) => {
      if (!S.me || id === S.me.id) return;
      if (r.t !== 'pos' || typeof r.la !== 'number') return;
      out.push(r);
    });
    out.sort((a, b) => (b.time || 0) - (a.time || 0));
    return out;
  }

  function renderTop() {
    if (!S.cfg) return;
    $('roomTitle').textContent = '방 · ' + S.cfg.code;
    const conn = $('roomSub');
    conn.className = 'topbar-sub conn ' + (S.online === true ? 'ok' : S.online === false ? 'bad' : 'warn');
    const n = friends().length;
    $('roomSubText').textContent = '친구 ' + n + '명 · ' +
      (S.lastPoll ? clockOf(S.lastPoll) + ' 확인' : '확인 중…');
  }

  function renderStatus() {
    const rec = myRecord();
    const title = $('statusTitle'), sub = $('statusSub'), dot = $('statusDot');
    const hasPos = rec && rec.t === 'pos';
    const busy = $('checkinBtn').dataset.busy === '1';

    dot.className = 'state-dot';
    if (busy) {
      title.textContent = '위치를 확인하는 중…';
      sub.textContent = '잠시만 기다려 주세요';
      dot.classList.add('warn');
    } else if (S.pendingFail) {
      title.textContent = '위치를 올리지 못했어요';
      sub.textContent = '인터넷을 확인하고 다시 눌러 주세요';
      dot.classList.add('bad');
    } else if (hasPos) {
      title.textContent = '내 위치 공유 중';
      sub.textContent = ago(rec.time) + ' 기록 · ' + clockOf(rec.time) +
        (rec.ac ? ' · 정확도 ±' + Math.round(rec.ac) + 'm' : '');
      dot.classList.add('ok');
    } else if (rec && rec.t === 'bye') {
      title.textContent = '내 위치를 지웠어요';
      sub.textContent = '다시 찍으면 친구들 지도에 나타나요';
    } else {
      title.textContent = '아직 찍은 기록이 없어요';
      sub.textContent = '아래 버튼을 누르면 지금 위치가 친구들 지도에 남아요';
    }
    $('eraseBtn').disabled = !hasPos;
    $('eraseBtn').style.opacity = hasPos ? '1' : '.5';
  }

  function renderList() {
    const ul = $('friendList');
    const mine = myLatLng();
    const rows = [];
    const my = myRecord();
    if (my && my.t === 'pos') {
      rows.push({ id: 'me', me: true, n: my.n, e: my.e, time: my.time, ac: my.ac, la: my.la, ln: my.ln });
    }
    friends().forEach((f) => rows.push(f));

    if (!rows.length) {
      ul.innerHTML = '<li class="empty"><b>아직 아무도 없어요</b>초대 링크를 복사해 친구에게 보내 보세요.</li>';
      $('friendsUpdated').textContent = '';
      return;
    }
    ul.innerHTML = rows.map((r) => {
      const old = Date.now() - (r.time || 0) > STALE_MS;
      const d = distText(haversine(mine, { lat: r.la, lng: r.ln }));
      const meta = [];
      if (d) meta.push('<span class="f-dist">' + d + '</span>');
      if (r.ac) meta.push('±' + Math.round(r.ac) + 'm');
      return '<li data-id="' + esc(r.me ? 'me' : r.id) + '">' +
        '<div class="avatar' + (r.me ? ' me' : old ? ' old' : '') + '">' + esc(r.e || '🙂') + '</div>' +
        '<div class="f-body">' +
          '<div class="f-name">' + esc(r.n || '?') +
            (r.me ? '<span class="tag blue">나</span>' : old ? '<span class="tag old">오래됨</span>' : '') +
          '</div>' +
          '<div class="f-meta">' + (meta.length ? meta.join('<span class="sep">·</span>') : '거리 확인 중') + '</div>' +
        '</div>' +
        '<span class="f-time' + (old ? ' old' : '') + '">' + ago(r.time) + '</span>' +
      '</li>';
    }).join('');
    $('friendsUpdated').textContent = '기록 ' + rows.length + '개';
  }

  function renderMapBadges() {
    const rec = myRecord();
    const badge = $('mapBadge');
    if (typeof L === 'undefined') {
      badge.className = 'badge bad';
      badge.textContent = '지도 없음';
    } else if (rec && rec.t === 'pos') {
      badge.className = 'badge ok';
      badge.textContent = '내 핀 ' + ago(rec.time);
    } else {
      badge.className = 'badge';
      badge.textContent = '내 핀 없음';
    }
    $('mapCount').textContent = '친구 ' + friends().length + '명';
  }

  function renderAll() {
    if (!S.cfg) return;
    renderTop();
    renderStatus();
    renderList();
    renderMapBadges();
    renderMap();
  }

  /* ─ 위치 ──────────────────────────────────── */
  function geoError(err) {
    const e = new Error('geo');
    e.code = err && err.code;
    return e;
  }
  function getPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(geoError({ code: 0 }));
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0) }),
        (err) => reject(geoError(err)),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
      );
    });
  }

  function startWatch() {
    if (S.watchId != null || !navigator.geolocation) return;
    try {
      S.watchId = navigator.geolocation.watchPosition(
        (p) => {
          const c = p.coords;
          if (!c) return;
          const next = { lat: c.latitude, lng: c.longitude, acc: Math.round(c.accuracy || 0), ts: Date.now() };
          // 정확도가 크게 나쁜 값은 무시
          if (S.myPos && c.accuracy > 1500 && (S.myPos.acc || 0) > 0 && c.accuracy > S.myPos.acc * 3) return;
          S.myPos = next;
          renderAll();
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 15000, timeout: 25000 }
      );
    } catch (e) {}
  }
  function stopWatch() {
    if (S.watchId == null) return;
    try { navigator.geolocation.clearWatch(S.watchId); } catch (e) {}
    S.watchId = null;
  }

  async function permState() {
    try {
      const st = await navigator.permissions.query({ name: 'geolocation' });
      return st.state;
    } catch (e) { return 'unknown'; }
  }

  function setBusy(on) {
    const btn = $('checkinBtn');
    btn.dataset.busy = on ? '1' : '0';
    btn.disabled = on;
    btn.textContent = on ? '위치 확인 중…' : '📍 지금 위치 찍기';
    renderStatus();
  }

  async function postPosition(pos, opts) {
    opts = opts || {};
    S.myPos = { lat: pos.lat, lng: pos.lng, acc: Math.round(pos.acc || 0), ts: Date.now() };
    const rec = {
      v: 1, t: 'pos', id: S.me.id,
      n: S.cfg.name, e: S.cfg.emoji,
      la: round5(pos.lat), ln: round5(pos.lng), ac: S.myPos.acc || 0,
      at: Date.now()
    };
    try {
      const j = await publish(rec);
      rec.time = (Number(j && j.time) || Math.floor(Date.now() / 1000)) * 1000;
      S.recs.set(S.me.id, rec);
      S.lastCheckin = rec.time;
      saveLast(rec.time);
      S.pendingFail = false;
      S.online = true;
      hideBanner('server');
      if (S.map && !S.mapCentered) {
        S.mapCentered = true;
        if (friends().length) fitAll();
        else S.map.setView([rec.la, rec.ln], 16);
      }
      renderAll();
      startWatch();
      if (!opts.silent) toast('지금 위치를 남겼어요');
      return true;
    } catch (err) {
      S.pendingFail = true;
      hideBanner();
      showBanner('server', '위치를 서버에 올리지 못했어요. ' + errHint(err), 'bad', { label: '다시 시도', run: () => checkIn({}) });
      renderAll();
      if (!opts.silent) toast('올리지 못했어요 — 다시 시도해 주세요', 'bad');
      return false;
    }
  }

  function errHint(err) {
    const m = String((err && err.message) || '');
    if (m === 'rate-limit') return '잠깐 사이에 너무 많이 찍었어요. 1분 뒤에 다시 눌러 주세요.';
    if (m.indexOf('http-') === 0) return '서버 응답 ' + m.slice(5) + '.';
    return '인터넷 연결을 확인해 주세요.';
  }

  async function checkIn(opts) {
    opts = opts || {};
    if (!S.cfg || $('checkinBtn').dataset.busy === '1') return false;
    if (!opts.silent) saveMute(0);   // 직접 눌렀으면 자동 체크인 쉼도 풀기
    setBusy(true);
    try {
      const pos = await getPosition();
      hideBanner('geo');
      return await postPosition(pos, opts);
    } catch (err) {
      if (err && err.code === 1) {
        showBanner('geo', '위치 권한이 꺼져 있어요. 주소창의 <b>자물쇠 → 위치 → 허용</b>으로 바꾼 뒤 다시 눌러 주세요.<br>또는 지도를 눌러 직접 찍을 수 있어요.', 'bad', { label: '지도에서 찍기', run: startPicking });
      } else if (err && err.code === 3) {
        showBanner('geo', '위치를 잡는 데 시간이 걸려요. 하늘이 보이는 곳에서 다시 눌러 주세요.', 'warn', { label: '지도에서 찍기', run: startPicking });
      } else {
        showBanner('geo', '위치를 확인하지 못했어요. 잠시 후 다시 눌러 주세요.', 'warn', { label: '지도에서 찍기', run: startPicking });
      }
      if (!opts.silent) toast('위치를 확인하지 못했어요', 'warn');
      return false;
    } finally {
      setBusy(false);
    }
  }

  /* ── 지도에서 직접 찍기 ─────────────────────── */
  function startPicking() {
    if (!S.map) { toast('지도를 먼저 불러와 주세요', 'warn'); return; }
    if (!S.picking) {
      hideBanner('geo');
      S.picking = true;
      $('mapWrap').classList.add('picking');
      toast('지도를 눌러 내 위치를 정해 주세요', 'warn');
      if (S.myPos) S.map.setView([S.myPos.lat, S.myPos.lng], 15);
    }
  }
  function onMapClick(e) {
    if (!S.picking) return;
    S.picking = false;
    $('mapWrap').classList.remove('picking');
    S.myPos = { lat: e.latlng.lat, lng: e.latlng.lng, acc: 0, ts: Date.now() };
    S.mapCentered = true;
    S.map.setView(e.latlng, Math.max(S.map.getZoom(), 15));
    setBusy(true);
    postPosition({ lat: e.latlng.lat, lng: e.latlng.lng, acc: 0 }, {}).then(() => setBusy(false));
  }

  /* ── 방 들어가기 / 나가기 ───────────────────── */
  async function enterRoom() {
    $('view-gate').classList.remove('active');
    $('view-map').classList.add('active');
    initMap();
    renderAll();
    fitAll();
    startPolling();
    // 서버에서 최근 12시간 기록 받아오기
    await refresh(false);
    renderAll();
    // 지도 첫 위치: 내 기록이 있으면 그 자리로, 친구들도 있으면 전부 보이게
    const mine0 = myLatLng();
    if (S.map && !S.mapCentered) {
      if (mine0) {
        S.mapCentered = true;
        S.map.setView([mine0.lat, mine0.lng], 15);
        if (friends().length) fitAll();
      } else if (friends().length) {
        S.mapCentered = true;
        fitAll();
      }
    }
    // 자동 체크인
    const now = Date.now();
    if (canAutoCheckin() && (!S.lastCheckin || now - S.lastCheckin > AUTO_GAP_MS)) {
      const st = await permState();
      if (st === 'granted') checkIn({ silent: true });
      else if (st !== 'denied') {
        showBanner('geo', '위치를 함께 쓰려면 <b>위치 권한</b>을 허용해 주세요. 아래 버튼을 누르면 지금 위치가 기록돼요.', 'warn');
      }
    }
    if (navigator.geolocation && S.lastCheckin) startWatch();
  }

  async function joinRoom(ev) {
    if (ev) ev.preventDefault();
    if (!crypto.subtle || !window.isSecureContext) {
      toast('이 브라우저에서는 암호화를 쓸 수 없어요', 'bad');
      return;
    }
    const code = $('codeInput').value.trim();
    const pass = $('passInput').value;
    const name = $('nameInput').value.trim();
    if (normCode(code).length < 2) return toast('방 코드를 2자 이상 넣어 주세요', 'warn');
    if (pass.length < 4) return toast('방 비밀번호를 4자 이상 넣어 주세요', 'warn');
    if (!name) return toast('닉네임을 넣어 주세요', 'warn');

    const btn = $('joinBtn');
    btn.disabled = true;
    btn.textContent = '방에 들어가는 중…';
    try {
      const d = await deriveRoom(code, pass);
      S.cfg = { code: d.code, pass: pass, name: name, emoji: S.emoji };
      S.topic = d.topic;
      S.key = d.key;
      S.me = { id: deviceId() };
      S.lastCheckin = 0;
      saveCfg();
      saveLast(0);
      await enterRoom();
      // 입장 버튼을 누른 그 자리에서 바로 첫 체크인
      checkIn({});
    } catch (err) {
      toast('방에 들어가지 못했어요: ' + ((err && err.message) || '알 수 없는 오류'), 'bad');
      $('view-map').classList.remove('active');
      $('view-gate').classList.add('active');
    } finally {
      btn.disabled = false;
      btn.textContent = '입장하고 위치 찍기';
    }
  }

  async function leaveRoom() {
    const ok = await confirmDialog({
      icon: '🚪', title: '이 기기에서 나갈까요?', sub: '방 코드와 비밀번호가 지워져요',
      text: '이 폰에 저장된 방 정보를 지우고, 친구들 지도에서 내 핀도 지워요. 방 코드와 비밀번호를 알고 있으면 다시 들어올 수 있어요.',
      ok: '나가기', danger: true
    });
    if (!ok) return;
    try { await postTombstone(); } catch (e) {}
    clearCfg();
    stopPolling();
    stopWatch();
    S.cfg = null; S.key = null; S.topic = ''; S.recs.clear(); S.myPos = null; S.lastCheckin = 0;
    if (S.map) { try { S.map.remove(); } catch (e) {} S.map = null; S.tiles = null; S.layerMe = null; S.layerFriends = null; }
    closeSheet();
    $('view-map').classList.remove('active');
    $('view-gate').classList.add('active');
    $('passInput').value = '';
    toast('방에서 나왔어요');
  }

  async function postTombstone() {
    if (!S.key || !S.cfg || !S.me) return false;
    const rec = { v: 1, t: 'bye', id: S.me.id, n: S.cfg.name, e: S.cfg.emoji, at: Date.now() };
    const j = await publish(rec);
    rec.time = (Number(j && j.time) || Math.floor(Date.now() / 1000)) * 1000;
    S.recs.set(S.me.id, rec);
    return true;
  }

  async function eraseMine() {
    const rec = myRecord();
    if (!rec || rec.t !== 'pos') { toast('지울 위치가 없어요', 'warn'); return; }
    const ok = await confirmDialog({
      icon: '🗑️', title: '내 위치를 지울까요?', sub: '이 방 사람들에게서 내 핀이 사라져요',
      text: '서버에 「지움」 기록을 남겨서 친구들 지도에서 내 핀이 사라져요. 다시 찍으면 또 나타나요.',
      ok: '지우기', danger: true
    });
    if (!ok) return;
    try {
      await postTombstone();
      S.lastCheckin = 0;
      saveLast(0);
      S.myPos = null;
      stopWatch();
      // 지운 뒤 바로 자동으로 다시 찍히지 않게 30분 쉬기
      saveMute(Date.now() + 30 * 60 * 1000);
      renderAll();
      toast('내 위치를 지웠어요');
    } catch (err) {
      toast('지우지 못했어요 — ' + errHint(err), 'bad');
    }
  }

  /* ── 새로고침 / 폴링 ────────────────────────── */
  let pollTimer = null;
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible') refresh(false); }, POLL_MS);
  }
  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function refresh(manual) {
    if (!S.key || S.polling) return;
    S.polling = true;
    const btn = $('refreshBtn');
    if (manual) btn.classList.add('spin');
    try {
      await pollServer();
      S.online = true;
      S.fails = 0;
      S.lastPoll = Date.now();
      hideBanner('net');
      if (S.map && !S.mapCentered) {
        const m0 = myLatLng();
        if (m0) { S.mapCentered = true; S.map.setView([m0.lat, m0.lng], 15); if (friends().length) fitAll(); }
        else if (friends().length) { S.mapCentered = true; fitAll(); }
      }
      renderAll();
      if (manual) toast('새로고침했어요');
    } catch (err) {
      S.online = false;
      S.fails = (S.fails || 0) + 1;
      renderAll();
      if (manual) toast('서버에 연결하지 못했어요', 'bad');
      if (S.fails >= 2) showBanner('net', '서버에 연결하지 못하고 있어요. 인터넷 연결을 확인해 주세요.', 'bad', { label: '다시 시도', run: () => refresh(true) });
    } finally {
      S.polling = false;
      btn.classList.remove('spin');
    }
  }

  /* ── 시트 ───────────────────────────────────── */
  function openSheet() {
    $('setName').value = S.cfg.name;
    S.setEmoji = S.cfg.emoji;
    buildEmojiGrid($('setEmojiGrid'), () => S.setEmoji, (e) => { S.setEmoji = e; paintEmojiGrid($('setEmojiGrid'), e); });
    $('setCode').textContent = S.cfg.code;
    $('passLen').textContent = S.cfg.pass.length + '자';
    $('autoSwitch').classList.toggle('on', S.auto);
    $('autoSwitch').setAttribute('aria-checked', S.auto ? 'true' : 'false');
    $('sheetSettings').hidden = false;
  }
  function closeSheet() { $('sheetSettings').hidden = true; }

  async function saveProfile() {
    const name = $('setName').value.trim();
    if (!name) return toast('닉네임을 넣어 주세요', 'warn');
    const changed = name !== S.cfg.name || S.setEmoji !== S.cfg.emoji;
    S.cfg.name = name;
    S.cfg.emoji = S.setEmoji;
    saveCfg();
    if (!changed) { closeSheet(); return; }
    const rec = myRecord();
    if (rec && rec.t === 'pos') {
      setBusy(true);
      await postPosition({ lat: rec.la, lng: rec.ln, acc: rec.ac }, { silent: true });
      setBusy(false);
    } else {
      renderAll();
    }
    closeSheet();
    toast('내 표시를 바꿨어요');
  }

  /* ── 복사 ───────────────────────────────────── */
  async function copyText(text, okMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      toast(okMsg || '복사했어요');
      return true;
    } catch (e) {
      toast('복사하지 못했어요 — 주소를 길게 눌러 복사해 주세요', 'warn');
      return false;
    }
  }
  function inviteUrl() { return location.origin + location.pathname; }

  /* ── 이모지 그리드 ──────────────────────────── */
  function buildEmojiGrid(el, get, onPick) {
    el.innerHTML = EMOJIS.map((e) => '<button type="button" data-e="' + e + '" aria-label="' + e + '">' + e + '</button>').join('');
    el.onclick = (ev) => {
      const b = ev.target.closest('button[data-e]');
      if (!b) return;
      onPick(b.dataset.e);
    };
    paintEmojiGrid(el, get());
  }
  function paintEmojiGrid(el, sel) {
    el.querySelectorAll('button[data-e]').forEach((b) => b.classList.toggle('on', b.dataset.e === sel));
  }

  /* ── 이벤트 묶기 ────────────────────────────── */
  function bind() {
    $('gateForm').addEventListener('submit', joinRoom);
    $('checkinBtn').addEventListener('click', () => checkIn({}));
    $('refreshBtn').addEventListener('click', () => refresh(true));
    $('eraseBtn').addEventListener('click', eraseMine);
    $('shareBtn').addEventListener('click', () => copyText(inviteUrl(), '초대 링크를 복사했어요'));
    $('settingsBtn').addEventListener('click', openSheet);
    $('fitBtn').addEventListener('click', fitAll);
    $('meBtn').addEventListener('click', centerMe);
    $('bannerClose').addEventListener('click', () => hideBanner());
    $('saveProfileBtn').addEventListener('click', saveProfile);
    $('copyCodeBtn').addEventListener('click', () => copyText(S.cfg.code, '방 코드를 복사했어요'));
    $('inviteBtn').addEventListener('click', () => copyText(inviteUrl(), '초대 링크를 복사했어요'));
    $('leaveBtn').addEventListener('click', leaveRoom);
    $('autoSwitch').addEventListener('click', () => {
      S.auto = !S.auto;
      saveAuto(S.auto);
      $('autoSwitch').classList.toggle('on', S.auto);
      $('autoSwitch').setAttribute('aria-checked', S.auto ? 'true' : 'false');
      toast(S.auto ? '열 때 자동으로 찍어요' : '자동 체크인을 껐어요');
    });
    $('confirmCancel').addEventListener('click', () => closeConfirm(false));
    $('confirmOk').addEventListener('click', () => closeConfirm(true));
    document.querySelectorAll('[data-close="sheet"]').forEach((el) => el.addEventListener('click', closeSheet));
    document.querySelectorAll('[data-close="modal"]').forEach((el) => el.addEventListener('click', () => closeConfirm(false)));
    $('friendList').addEventListener('click', (ev) => {
      const li = ev.target.closest('li[data-id]');
      if (!li || li.dataset.id === 'me') return;
      focusFriend(li.dataset.id);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        refresh(false);
        if (canAutoCheckin() && S.cfg && Date.now() - (S.lastCheckin || 0) > AUTO_GAP_MS) {
          permState().then((st) => { if (st === 'granted') checkIn({ silent: true }); });
        }
        if (S.lastCheckin) startWatch();
      } else {
        stopWatch();
      }
    });
    addEventListener('resize', () => { if (S.map) setTimeout(() => S.map.invalidateSize(), 150); });
    addEventListener('orientationchange', () => { if (S.map) setTimeout(() => S.map.invalidateSize(), 300); });
    // 시간 표시 갱신
    setInterval(() => { if (S.cfg) { renderStatus(); renderList(); renderMapBadges(); } }, 15000);
  }

  /* ── 시작 ───────────────────────────────────── */
  async function boot() {
    S.auto = loadAuto();
    S.lastCheckin = loadLast();
    S.muteUntil = Number(localStorage.getItem(LS.mute) || 0) || 0;
    S.me = { id: deviceId() };
    buildEmojiGrid($('emojiGrid'), () => S.emoji, (e) => { S.emoji = e; paintEmojiGrid($('emojiGrid'), e); });
    bind();

    const cfg = loadCfg();
    if (cfg) {
      try {
        const d = await deriveRoom(cfg.code, cfg.pass);
        S.cfg = cfg;
        S.topic = d.topic;
        S.key = d.key;
        await enterRoom();
      } catch (e) {
        console.warn('restore failed', e);
        $('codeInput').value = cfg.code || '';
        $('nameInput').value = cfg.name || '';
      }
    } else {
      $('nameInput').value = '';
    }
    S.booted = true;

    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  /* 테스트/점검용 손잡이 */
  window.__spot = {
    state: S, deriveRoom, seal, unseal, publish, pollServer, refresh, checkIn,
    postPosition, renderAll, fitAll, startPicking, postTombstone,
    join: (code, pass, name, emoji) => {
      $('codeInput').value = code; $('passInput').value = pass; $('nameInput').value = name;
      if (emoji) { S.emoji = emoji; paintEmojiGrid($('emojiGrid'), emoji); }
      return joinRoom(null);
    },
    setPos: (lat, lng, acc) => { S.myPos = { lat, lng, acc: acc || 0, ts: Date.now() }; renderAll(); },
    friends: () => friends(),
    inviteUrl
  };

  document.addEventListener('DOMContentLoaded', boot);
  if (document.readyState !== 'loading') boot();
})();
