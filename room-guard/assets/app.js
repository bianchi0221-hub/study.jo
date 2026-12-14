/* ══════════════════════════════════════════════════════════════
   룸가드 (Room Guard) · 무선 방 감시
   공기계 → 센서/송출, 확인용 폰 → 모니터
   WebRTC P2P (PeerJS) · DataChannel 텔레메트리 · ntfy 푸시
   ══════════════════════════════════════════════════════════════ */
(() => {
'use strict';

/* ─────────────── 상수 ─────────────── */
const SLOT_DEFAULTS = [
  { id: 'a', num: 1, name: '1번 방',    tag: '침실', icon: '🛏️' },
  { id: 'b', num: 2, name: '2번 문 앞', tag: '현관', icon: '🚪' },
  { id: 'c', num: 3, name: '3번 책상',  tag: '생활', icon: '🪑' },
  { id: 'd', num: 4, name: '4번 예비',  tag: '예비', icon: '📦' },
];
const SLOTS = SLOT_DEFAULTS.map((s) => ({ ...s }));
const SALT = 'roomguard|v2|9f2a-7c1d|home-slot-link';
const HOME_MIN = 4;               // 집 코드 최소 길이
const HOME_KEEP = 8;              // 기기에 저장해 두는 집 개수
const TICK = 200;                 // 텔레메트리 주기 (ms)
const MAX_LOG = 40;

const ICE = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:global.stun.twilio.com:3478' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
  ],
  sdpSemantics: 'unified-plan',
  iceCandidatePoolSize: 8,
};

/* ─────────────── 잡동사니 ─────────────── */
const q = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const store = {
  get(k, d) { try { const v = localStorage.getItem('rg:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rg:' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('rg:' + k); } catch {} },
};
const pad2 = (n) => String(n).padStart(2, '0');
const clock = (ts = Date.now()) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
const dayClock = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

let toastTimer = null;
function toast(msg, kind = '') {
  const t = q('toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

async function sha256Hex(str) {
  if (crypto && crypto.subtle && crypto.subtle.digest) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // http(비보안) 환경 폴백 — 보안 강도는 낮지만 동작은 함
  let h1 = 0x811c9dc5, h2 = 0x1000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = (h1 ^ c) * 16777619 >>> 0;
    h2 = (h2 + c * (i + 7)) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 10; i++) {
    h1 = (h1 * 16777619 ^ h2) >>> 0; h2 = (h2 * 2246822519 ^ h1) >>> 0;
    out += h1.toString(16).padStart(8, '0');
  }
  return out;
}

async function derivePeerId(slotId, pw, home) {
  // 집 코드 + 칸 + 비밀번호 세 가지가 모두 같이야만 같은 연결 주소가 나온다
  const h = normalizeHome(home == null ? loadHome() : home);
  const hex = await sha256Hex(`home:${h}|slot:${slotId}|pw:${pw}|${SALT}`);
  return 'rg' + hex.slice(0, 40);
}

function waitForPeer(timeout = 15000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function poll() {
      if (window.Peer) return resolve(window.Peer);
      if (Date.now() - t0 > timeout) return reject(new Error('peerjs-load'));
      setTimeout(poll, 150);
    })();
  });
}

function slotById(id) { return SLOTS.find((s) => s.id === id) || SLOTS[0]; }
function slotLabel(slot) { return slot.name || `${slot.num}번 칸`; }

/* ─────────────── 집(집 코드) ───────────────
   집 코드와 칸 이름은 이 기기 localStorage에만 남는다. 서버로 보내지 않고,
   연결 주소(Peer ID)를 만들 때만 쓰인다. 같은 주소로 들어온 다른 사람은
   자기 기기 저장소가 비어 있어 이 집의 칸·이름을 전혀 보지 못한다. */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function normalizeHome(v) {
  return String(v == null ? '' : v)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[A-Z]/g, (c) => c.toLowerCase());   // 영문 대소문자는 같게 본다
}
function loadHome() {
  const h = store.get('home', '');
  return typeof h === 'string' ? normalizeHome(h) : '';
}
function loadHomes() {
  const list = store.get('homes', []);
  return Array.isArray(list) ? list.map(normalizeHome).filter((x) => x) : [];
}
function saveHome(code) {
  const c = normalizeHome(code);
  if (!c) return;
  store.set('home', c);
  store.set('homes', [c, ...loadHomes().filter((x) => x !== c)].slice(0, HOME_KEEP));
}
function forgetHome(code) {
  const c = normalizeHome(code);
  store.set('homes', loadHomes().filter((x) => x !== c));
  if (loadHome() === c) store.del('home');
}

function applySlotNames() {
  const names = store.get('slotNames', {}) || {};
  SLOTS.forEach((s) => {
    const def = SLOT_DEFAULTS.find((d) => d.id === s.id);
    const n = typeof names[s.id] === 'string' ? names[s.id].trim() : '';
    s.name = n ? n.slice(0, 16) : def.name;
  });
}

function syncSlotNameInputs() {
  const names = store.get('slotNames', {}) || {};
  document.querySelectorAll('[data-slot-name]').forEach((inp) => {
    const def = SLOT_DEFAULTS.find((d) => d.id === inp.dataset.slotName);
    inp.value = typeof names[inp.dataset.slotName] === 'string' ? names[inp.dataset.slotName] : '';
    inp.placeholder = def ? def.name : '';
  });
}

function updateHomeUI() {
  const h = loadHome();
  q('homeHomeName').textContent = h || '집 코드 넣기';
  q('homeNote').innerHTML = h
    ? `지금 집: <b>${esc(h)}</b><br>공기계와 확인용 폰에 같은 집 코드·칸·비밀번호가 모두 같아야 연결돼요.`
    : '아직 집 코드를 넣지 않았어요.';
}

function renderGate() {
  const cur = loadHome();
  const list = loadHomes();
  q('gateSavedCard').hidden = list.length === 0;
  q('gateList').innerHTML = list.map((c) => `
    <div class="gate-item">
      <button class="gate-pick" data-home="${esc(c)}" type="button">
        <span class="gate-dot${c === cur ? ' on' : ''}"></span>
        <span>${esc(c)}</span>
        ${c === cur ? '<b>사용 중</b>' : ''}
      </button>
      <button class="gate-del" data-forget="${esc(c)}" type="button" aria-label="이 집을 이 기기에서 지우기">✕</button>
    </div>`).join('');
}

/* ─────────────── 화면 전환 ─────────────── */
const VIEWS = ['gate', 'home', 'slots', 'monitor', 'sensor'];
function show(name) {
  VIEWS.forEach((v) => q('view-' + v).classList.toggle('active', v === name));
  window.scrollTo({ top: 0, behavior: 'instant' });
}
function goHome() {
  if (loadHome()) { updateHomeUI(); show('home'); return; }
  renderGate();
  show('gate');
}
function enterHome(code) {
  const c = normalizeHome(code);
  if (c.length < HOME_MIN) return false;
  saveHome(c);
  q('gateInput').value = '';
  q('gateHint').innerHTML = `공기계와 확인용 폰에 <b>같은 집 코드</b>를 넣으면 연결돼요. 코드를 모르는 사람은 같은 주소로 들어와도 다른 집과 섞이지 않아요.`;
  updateHomeUI();
  renderSlots(store.get('lastRole', 'monitor'));
  show('home');
  toast('🏠 ' + c);
  return true;
}

/* ─────────────── 칸 그리드 ─────────────── */
function renderSlots(role) {
  const lastUsed = store.get('lastSlot', 'a');
  q('slotGrid').innerHTML = SLOTS.map((s) => `
    <button class="slot ${s.id === lastUsed ? 'occupied' : ''}" data-slot="${s.id}">
      <div class="slot-top">
        <span class="slot-num">SLOT ${pad2(s.num)}</span>
        <span class="slot-ico">${s.icon}</span>
      </div>
      <div>
        <div class="slot-name">${esc(s.name)}</div>
        <div class="slot-tag">${role === 'sensor' ? '이 칸으로 송출' : '이 칸 보기'} · 🔒</div>
      </div>
    </button>`).join('');
  q('slotGrid').querySelectorAll('[data-slot]').forEach((b) => {
    b.addEventListener('click', () => openPw(slotById(b.dataset.slot), role));
  });
}

/* ─────────────── 비밀번호 모달 ─────────────── */
let pwCtx = null;
function openPw(slot, role) {
  if (!loadHome()) { renderGate(); show('gate'); return; }
  pwCtx = { slot, role };
  q('pwIcon').textContent = role === 'sensor' ? '📡' : '📱';
  q('pwTitle').textContent = slotLabel(slot);
  q('pwSub').textContent = `🏠 ${loadHome()} · ` + (role === 'sensor' ? '공기계 · 이 칸으로 송출' : '확인용 휴대폰 · 이 칸 보기');
  q('pwHint').innerHTML = '공기계와 <b>같은 비밀번호</b>를 넣어야 연결돼요. (4자 이상)';
  const input = q('pwInput');
  input.value = '';
  q('pwModal').hidden = false;
  setTimeout(() => { input.focus(); input.select(); }, 60);
}
function closePw() { q('pwModal').hidden = true; pwCtx = null; }
q('pwModal').addEventListener('click', (e) => { if (e.target.matches('[data-close-pw]')) closePw(); });
q('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pwCtx) return;
  if (!loadHome()) { closePw(); renderGate(); show('gate'); return; }
  const pw = q('pwInput').value.trim();
  if (pw.length < 4) { q('pwHint').innerHTML = '<b style="color:#fca5a5">4자 이상</b>으로 정해 주세요.'; return; }
  const { slot, role } = pwCtx;
  q('pwInput').value = '';
  closePw();
  store.set('lastSlot', slot.id);
  store.set('lastRole', role);
  if (role === 'sensor') Sensor.start(slot, pw); else Monitor.start(slot, pw);
});

/* ─────────────── 집 코드 화면 ─────────────── */
q('gateForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = normalizeHome(q('gateInput').value);
  if (code.length < HOME_MIN) {
    q('gateHint').innerHTML = '<b style="color:#fca5a5">집 코드를 4자 이상</b>으로 넣어 주세요.';
    return;
  }
  enterHome(code);
});
q('gateList').addEventListener('click', (e) => {
  const del = e.target.closest('[data-forget]');
  if (del) {
    forgetHome(del.dataset.forget);
    renderGate(); updateHomeUI();
    toast('이 기기에서 지웠어요');
    return;
  }
  const pick = e.target.closest('[data-home]');
  if (pick) enterHome(pick.dataset.home);
});
q('homeHomePill').addEventListener('click', () => { renderGate(); show('gate'); });
q('homeSettingsBtn').addEventListener('click', () => openSheet());

/* ── 칸 이름 편집 (이 기기에서만) ── */
document.querySelectorAll('[data-slot-name]').forEach((inp) => {
  inp.addEventListener('change', () => {
    const id = inp.dataset.slotName;
    const def = SLOT_DEFAULTS.find((d) => d.id === id);
    const v = inp.value.trim().slice(0, 16);
    const names = store.get('slotNames', {}) || {};
    if (v && def && v !== def.name) names[id] = v; else delete names[id];
    store.set('slotNames', names);
    applySlotNames();
    renderSlots(store.get('lastRole', 'monitor'));
    syncSlotNameInputs();
    if (Sensor.active && Sensor.slot) q('sSlotLabel').textContent = slotLabel(Sensor.slot) + ' · 센서';
    if (Monitor.active && Monitor.slot) q('mSlotLabel').textContent = slotLabel(Monitor.slot);
    toast('칸 이름을 저장했어요');
  });
});

/* ─────────────── 역할 선택 · 뒤로 ─────────────── */
document.querySelectorAll('[data-role]').forEach((b) => {
  b.addEventListener('click', () => {
    const role = b.dataset.role;
    store.set('lastRole', role);
    q('slotsTitle').textContent = role === 'sensor' ? '어느 칸을 지켜볼까요?' : '어느 칸을 볼까요?';
    q('slotsSub').textContent = role === 'sensor' ? '공기계 · 센서 송출' : '확인용 휴대폰 · 모니터';
    renderSlots(role);
    show('slots');
  });
});
document.querySelectorAll('[data-back]').forEach((b) => {
  b.addEventListener('click', () => {
    const to = b.dataset.back;
    if (to === 'home') { Monitor.stop(); Sensor.stop(); goHome(); return; }
    if (to === 'slots') {
      if (q('view-sensor').classList.contains('active')) Sensor.stop();
      if (q('view-monitor').classList.contains('active')) Monitor.stop();
      renderSlots(store.get('lastRole', 'monitor'));
      show('slots');
    }
  });
});

/* ─────────────── 감도 값 ─────────────── */
function loadSens() {
  return store.get('sens', { snd: 60, mot: 55, vib: 55 });
}
function thresholdFor(sens) { return 96 - sens * 0.72; }   // 감도 0→96%, 100→24%

/* ══════════════════════════════════════════════════════════════
   센서 (공기계)
   ══════════════════════════════════════════════════════════════ */
const Sensor = {
  active: false,
  slot: null, pw: '', peerId: '', peer: null,
  stream: null, facing: 'environment',
  audioWanted: true, hasAudio: false,
  ac: null, analyser: null, abuf: null,
  can: null, cctx: null, prevFrame: null,
  lv: { snd: 0, mot: 0, vib: 0, light: 0 },
  sens: loadSens(),
  conns: new Map(), calls: new Map(),
  battery: { level: null, charging: null },
  torch: false, torchOK: false,
  ntfy: store.get('ntfy', ''),
  cooldown: { snd: 0, mot: 0, vib: 0, light: 0 },
  over: { snd: 0, mot: 0, vib: 0 },
  motBase: null,
  wakeLock: null,
  timers: [],
  log: [],
  siren: null,
  peerIdRetry: 0,

  async start(slot, pw) {
    if (this.active) this.stop();
    this.home = loadHome();
    if (!this.home) { renderGate(); show('gate'); return; }
    this.active = true;
    this.slot = slot; this.pw = pw;
    this.sens = loadSens();
    this.log = store.get('log:' + slot.id, []);
    q('sSlotLabel').textContent = slotLabel(slot) + ' · 센서';
    q('sTimeline').innerHTML = '';
    this.renderLog();
    this.setConn('준비 중…', '');
    show('sensor');
    q('stealth').hidden = true;
    this.stealthOn = false;

    this.acquireWakeLock();
    await this.startCamera(this.facing);
    this.startLoops();
    this.watchMotion();
    this.watchBattery();
    this.connectPeer();
  },

  stop() {
    if (!this.active) return;
    this.active = false;
    this.timers.forEach(clearInterval); this.timers = [];
    try { this.peer && this.peer.destroy(); } catch {}
    this.peer = null; this.conns.clear(); this.calls.clear();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    try { this.ac.stop(); } catch {}
    this.ac = null; this.analyser = null;
    try { this.wakeLock && this.wakeLock.release(); } catch {}
    this.wakeLock = null;
    this.stopSiren();
    q('localVideo').srcObject = null;
  },

  /* ── 카메라 ── */
  async startCamera(facing) {
    const base = {
      video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24 } },
      audio: this.audioWanted
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
        : false,
    };
    q('sPerm').hidden = false;
    q('sPermTitle').textContent = '카메라를 켜는 중…';
    q('sPermDesc').innerHTML = '권한 창이 뜨면 <b>허용</b>을 눌러 주세요.';

    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia(base);
    } catch (e1) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: base.video, audio: false });
        this.hasAudio = false;
        q('sAudioBtn').textContent = '🔈 마이크';
        q('sAudioBtn').classList.remove('on');
      } catch (e2) {
        q('sPermTitle').textContent = '카메라를 열 수 없어요';
        q('sPermDesc').innerHTML = '주소창 옆 자물쇠 → 권한에서 <b>카메라</b>를 허용한 뒤 다시 눌러 주세요.';
        q('sPermBtn').hidden = false;
        console.warn('[sensor] camera failed', e1, e2);
        return;
      }
    }

    this.hasAudio = stream.getAudioTracks().length > 0;
    this.stream = stream;
    const v = q('localVideo');
    v.srcObject = stream;
    v.play().catch(() => {});
    q('sPerm').hidden = true;
    q('sCamBadge').textContent = facing === 'user' ? '전면 카메라' : '후면 카메라';
    q('sAudioBtn').textContent = this.hasAudio ? '🎙 마이크' : '🔈 마이크';
    q('sAudioBtn').classList.toggle('on', this.hasAudio);

    this.setupAnalyser();
    this.updateTorchSupport();
    this.callAll();
  },

  async switchCamera() {
    const next = this.facing === 'environment' ? 'user' : 'environment';
    const prevTrack = this.stream && this.stream.getVideoTracks()[0];
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: next }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      const track = s.getVideoTracks()[0];
      for (const call of this.calls.values()) {
        try {
          const pc = call.peerConnection;
          const sender = pc && pc.getSenders().find((x) => x.track && x.track.kind === 'video');
          if (sender) await sender.replaceTrack(track);
        } catch (e) { console.warn('replaceTrack', e); }
      }
      if (prevTrack) prevTrack.stop();
      const keep = this.stream ? this.stream.getAudioTracks() : [];
      this.stream = new MediaStream([track, ...keep]);
      q('localVideo').srcObject = this.stream;
      q('localVideo').play().catch(() => {});
      this.facing = next;
      q('sCamBadge').textContent = next === 'user' ? '전면 카메라' : '후면 카메라';
      this.torch = false;
      q('sTorch').classList.remove('on');
      toast(next === 'user' ? '전면 카메라로 전환' : '후면 카메라로 전환');
      this.updateTorchSupport();
    } catch (e) {
      toast('이 기기에서는 카메라를 바꿀 수 없어요', 'warn');
    }
  },

  updateTorchSupport() {
    const t = this.stream && this.stream.getVideoTracks()[0];
    let ok = false;
    try { ok = !!(t && t.getCapabilities && t.getCapabilities().torch); } catch {}
    this.torchOK = ok;
    q('sTorch').disabled = !ok;
    q('sTorch').querySelector('b').textContent = ok ? '손전등' : '손전등 불가';
  },

  async setTorch(on) {
    const t = this.stream && this.stream.getVideoTracks()[0];
    if (!t) return false;
    try {
      await t.applyConstraints({ advanced: [{ torch: !!on }] });
      this.torch = !!on;
      q('sTorch').classList.toggle('on', this.torch);
      return true;
    } catch (e) {
      toast('이 카메라에서는 손전등을 쓸 수 없어요', 'warn');
      return false;
    }
  },

  async enableAudio() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      const track = s.getAudioTracks()[0];
      this.hasAudio = true;
      const vt = this.stream ? this.stream.getVideoTracks() : [];
      this.stream = new MediaStream([...vt, track]);
      q('localVideo').srcObject = this.stream;
      for (const call of this.calls.values()) {
        try {
          const pc = call.peerConnection;
          const sender = pc && pc.getSenders().find((x) => x.track && x.track.kind === 'audio');
          if (sender) await sender.replaceTrack(track);
        } catch {}
      }
      this.setupAnalyser();
      q('sAudioBtn').textContent = '🎙 마이크';
      q('sAudioBtn').classList.add('on');
      toast('마이크 연결됨');
    } catch (e) {
      toast('마이크를 열 수 없어요 — 권한을 확인해 주세요', 'warn');
    }
  },

  /* ── 소리 분석 ── */
  setupAnalyser() {
    const track = this.stream && this.stream.getAudioTracks()[0];
    if (!track) return;
    try {
      if (!this.ac) {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ac = new AC();
      }
      if (this.ac.state === 'suspended') this.ac.resume().catch(() => {});
      const src = this.ac.createMediaStreamSource(new MediaStream([track]));
      this.analyser = this.ac.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.4;
      src.connect(this.analyser);
      this.abuf = new Float32Array(this.analyser.fftSize);
    } catch (e) { console.warn('analyser', e); }
  },

  /* ── 감지 루프 ── */
  startLoops() {
    // 소리 100ms
    this.timers.push(setInterval(() => this.readSound(), 100));
    // 카메라 움직임 + 밝기 260ms
    this.can = document.createElement('canvas'); this.can.width = 160; this.can.height = 120;
    this.cctx = this.can.getContext('2d', { willReadFrequently: true });
    this.timers.push(setInterval(() => this.readMotion(), 260));
    // 텔레메트리 200ms
    this.timers.push(setInterval(() => this.broadcastState(), TICK));
    // 화면 표시 갱신
    this.timers.push(setInterval(() => this.renderMeters(), 140));
  },

  readSound() {
    if (!this.analyser) { this.lv.snd *= 0.9; return; }
    this.analyser.getFloatTimeDomainData(this.abuf);
    let sum = 0;
    for (let i = 0; i < this.abuf.length; i++) sum += this.abuf[i] * this.abuf[i];
    const rms = Math.sqrt(sum / this.abuf.length);
    const db = 20 * Math.log10(rms + 1e-9);          // 대략 -90 ~ 0
    const level = clamp((db + 68) / 58 * 100, 0, 100); // -68dB→0, -10dB→100
    this.lv.snd = Math.max(level, this.lv.snd * 0.68);
    this.checkEvent('snd', this.lv.snd, 2, 6500);
  },

  readMotion() {
    const v = q('localVideo');
    if (!v.videoWidth || !this.cctx) return;
    try { this.cctx.drawImage(v, 0, 0, 160, 120); } catch { return; }
    const img = this.cctx.getImageData(0, 0, 160, 120).data;
    if (!this.prevFrame) { this.prevFrame = new Uint8ClampedArray(img); return; }
    const prev = this.prevFrame;
    let changed = 0, sumDiff = 0, sumLuma = 0;
    for (let i = 0; i < img.length; i += 4) {
      const lg = (img[i] * 299 + img[i + 1] * 587 + img[i + 2] * 114) / 1000;
      const lp = (prev[i] * 299 + prev[i + 1] * 587 + prev[i + 2] * 114) / 1000;
      const d = Math.abs(lg - lp);
      if (d > 16) changed++;
      sumDiff += d; sumLuma += lg;
    }
    this.prevFrame.set(img);
    const px = img.length / 4;
    const ratio = changed / px;
    const mean = sumDiff / px;
    const level = clamp(ratio * 100 * 3.4 + mean * 1.6, 0, 100);
    this.lv.mot = Math.max(level, this.lv.mot * 0.62);
    this.lv.light = clamp((sumLuma / px) / 255 * 100, 0, 100);
    this.checkEvent('mot', this.lv.mot, 1, 5000);
  },

  watchMotion() {
    const handler = (e) => {
      const a = e.accelerationIncludingGravity || e.acceleration;
      if (!a || (a.x == null && a.y == null && a.z == null)) return;
      const mag = Math.hypot(a.x || 0, a.y || 0, a.z || 0);
      if (this.motBase == null) { this.motBase = mag; return; }
      this.motBase = this.motBase * 0.93 + mag * 0.07;
      const delta = Math.abs(mag - this.motBase);
      const level = clamp(delta * 42, 0, 100);
      this.lv.vib = Math.max(level, this.lv.vib * 0.74);
      this.checkEvent('vib', this.lv.vib, 1, 4200);
    };
    this.motionHandler = handler;
    window.addEventListener('devicemotion', handler);
    this.requestMotionPermission(true);
  },

  async requestMotionPermission(silent) {
    const D = window.DeviceMotionEvent;
    if (!D) {
      q('sMotion').classList.add('warn');
      q('sMotion').querySelector('b').textContent = '진동 감지 불가';
      return false;
    }
    let state = 'granted';
    if (typeof D.requestPermission === 'function') {
      try { state = await D.requestPermission(); } catch (e) { state = 'denied'; }
    }
    const ok = state === 'granted';
    q('sMotion').classList.toggle('warn', !ok);
    q('sMotion').querySelector('b').textContent = ok ? '진동 감지 중' : '움직임 허용';
    if (!ok && !silent) toast('움직임 감지를 허용해야 진동·문 열림을 알 수 있어요', 'warn');
    return ok;
  },

  checkEvent(type, level, needTicks, cooldownMs) {
    const th = thresholdFor(this.sens[type]);
    const now = Date.now();
    if (level >= th) {
      this.over[type] = (this.over[type] || 0) + 1;
      if (this.over[type] >= needTicks && now - this.cooldown[type] > cooldownMs) {
        this.cooldown[type] = now;
        this.over[type] = 0;
        this.fire(type, level);
      }
    } else {
      this.over[type] = 0;
    }
  },

  async fire(type, level) {
    const img = this.capture();
    const ev = { type, ts: Date.now(), level: Math.round(level), img };
    this.pushLog(ev);
    this.broadcast({ n: 'ev', ...ev });
    if (this.ntfy) this.ntfySend(ev);
  },

  capture(maxW = 480, quality = 0.55) {
    const v = q('localVideo');
    if (!v.videoWidth) return null;
    const w = Math.min(maxW, v.videoWidth);
    const h = Math.round(v.videoHeight * (w / v.videoWidth));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const cx = c.getContext('2d');
    cx.drawImage(v, 0, 0, w, h);
    try { return c.toDataURL('image/webp', quality); }
    catch { return c.toDataURL('image/jpeg', quality); }
  },

  /* ── 로그 ── */
  pushLog(ev) {
    this.log.unshift(ev);
    this.log = this.log.slice(0, MAX_LOG);
    store.set('log:' + this.slot.id, this.log.slice(0, 12));
    this.renderLog();
  },

  renderLog() {
    const ul = q('sTimeline');
    if (!this.log.length) { ul.innerHTML = '<li class="empty">아직 감지된 일이 없어요.</li>'; q('sLogCount').textContent = ''; return; }
    q('sLogCount').textContent = `${this.log.length}건`;
    ul.innerHTML = this.log.slice(0, 12).map(logItemHTML).join('');
    bindThumbs(ul);
  },

  /* ── 배터리 ── */
  async watchBattery() {
    try {
      if (!navigator.getBattery) return;
      const b = await navigator.getBattery();
      const upd = () => { this.battery = { level: b.level, charging: b.charging }; };
      upd();
      b.addEventListener('levelchange', upd);
      b.addEventListener('chargingchange', upd);
    } catch {}
  },

  /* ── 상태 송출 ── */
  stateMsg() {
    return {
      n: 't', ts: Date.now(),
      lv: { snd: Math.round(this.lv.snd), mot: Math.round(this.lv.mot), vib: Math.round(this.lv.vib), light: Math.round(this.lv.light) },
      bat: this.battery, cam: this.facing, torch: this.torch,
      sens: this.sens, ntfy: !!this.ntfy, mic: this.hasAudio, links: this.conns.size,
    };
  },
  broadcastState() {
    if (!this.conns.size) return;
    const msg = this.stateMsg();
    for (const c of this.conns.values()) if (c.open) { try { c.send(msg); } catch {} }
  },
  broadcast(obj) {
    for (const c of this.conns.values()) if (c.open) { try { c.send(obj); } catch {} }
  },

  /* ── Peer ── */
  async connectPeer() {
    let Peer;
    try { Peer = await waitForPeer(); }
    catch { this.setConn('연결 모듈을 못 불러왔어요', 'warn'); return; }
    this.peerId = await derivePeerId(this.slot.id, this.pw, this.home);

    const make = () => {
      try { this.peer && this.peer.destroy(); } catch {}
      const p = new Peer(this.peerId, { config: ICE, debug: 0 });
      this.peer = p;
      p.on('open', () => this.setConn(this.conns.size ? `연결됨 · ${this.conns.size}대` : '대기 중 · 확인용 폰을 기다려요', this.conns.size ? 'ok' : 'warn'));
      p.on('connection', (conn) => this.bindConn(conn));
      p.on('disconnected', () => { try { p.reconnect(); } catch {} });
      p.on('error', (err) => {
        console.warn('[peer]', err.type, err);
        if (err.type === 'unavailable-id') {
          if (this.peerIdRetry++ < 3) { this.setConn('연결 준비 중…', 'warn'); setTimeout(make, 2500); }
          else this.setConn('다른 기기가 같은 칸을 쓰고 있어요', 'warn');
        } else if (err.type === 'network' || err.type === 'server-error') {
          this.setConn('서버 연결 재시도 중…', 'warn');
          setTimeout(make, 4000);
        }
      });
    };
    make();
  },

  bindConn(conn) {
    conn.on('open', () => {
      this.conns.set(conn.peer, conn);
      this.setConn(`연결됨 · ${this.conns.size}대`, 'ok');
      try { conn.send({ n: 'hi', slot: this.slot.num, sens: this.sens, ntfy: this.ntfy, cam: this.facing }); } catch {}
      this.sendStateTo(conn);
      this.callMonitor(conn.peer);
      toast('확인용 폰이 연결됐어요');
    });
    conn.on('data', (d) => this.onCmd(d, conn));
    conn.on('close', () => { this.conns.delete(conn.peer); this.calls.delete(conn.peer); this.setConn(this.conns.size ? `연결됨 · ${this.conns.size}대` : '대기 중 · 확인용 폰을 기다려요', this.conns.size ? 'ok' : 'warn'); });
    conn.on('error', (e) => console.warn('conn err', e));
  },

  sendStateTo(conn) { try { conn.send(this.stateMsg()); } catch {} },

  callMonitor(peerId) {
    if (!this.stream || !this.peer || !this.peer.open) return;
    if (this.calls.has(peerId)) return;
    try {
      const call = this.peer.call(peerId, this.stream);
      this.calls.set(peerId, call);
      call.on('close', () => this.calls.delete(peerId));
      call.on('error', (e) => { console.warn('call err', e); this.calls.delete(peerId); });
    } catch (e) { console.warn('call', e); }
  },
  callAll() { for (const id of this.conns.keys()) this.callMonitor(id); },

  onCmd(d, conn) {
    if (!d || typeof d !== 'object') return;
    switch (d.cmd) {
      case 'hello':
        try { conn.send({ n: 'hi', slot: this.slot.num, sens: this.sens, ntfy: this.ntfy, cam: this.facing }); } catch {}
        this.sendStateTo(conn);
        this.callMonitor(conn.peer);
        break;
      case 'set':
        if (d.sens) { this.sens = { ...this.sens, ...d.sens }; store.set('sens', this.sens); }
        break;
      case 'cam':
        if ((d.facing === 'user') !== (this.facing === 'user')) this.switchCamera();
        break;
      case 'torch':
        this.setTorch(!!d.on);
        break;
      case 'siren':
        d.on ? this.startSiren() : this.stopSiren();
        break;
      case 'snap': {
        const img = this.capture(720, 0.62);
        const ev = { type: 'snap', ts: Date.now(), level: 0, img, manual: true };
        try { conn.send({ n: 'ev', ...ev }); } catch {}
        toast('스냅샷을 찍었어요');
        break;
      }
      case 'ntfy': {
        const topic = String(d.topic || '').trim();
        this.ntfy = /^[A-Za-z0-9_-]{3,64}$/.test(topic) ? topic : '';
        store.set('ntfy', this.ntfy);
        try { conn.send({ n: 'ack', what: 'ntfy', ok: !!this.ntfy, topic: this.ntfy }); } catch {}
        break;
      }
      case 'ntfytest':
        this.ntfySend({ type: 'test', ts: Date.now(), level: 0 }, true);
        break;
      case 'ping':
        try { conn.send({ n: 'pong', ts: d.ts }); } catch {}
        break;
    }
  },

  /* ── ntfy ── */
  async ntfySend(ev, isTest = false) {
    if (!this.ntfy) { if (isTest) toast('먼저 알림 토픽을 저장해 주세요', 'warn'); return; }
    const names = { snd: '소리가 감지됐어요', mot: '움직임이 감지됐어요', vib: '진동 · 문 열림이 감지됐어요', snap: '스냅샷', test: '테스트 알림이에요' };
    const body = isTest
      ? `${slotLabel(this.slot)} · 알림이 잘 오고 있어요 ✅`
      : `${slotLabel(this.slot)} · ${clock(ev.ts)}\n${names[ev.type] || '감지'} (${ev.level}%)`;
    const payload = {
      topic: this.ntfy,
      title: isTest ? '룸가드 · 테스트' : '룸가드 · ' + (names[ev.type] || '감지'),
      message: body,
      priority: isTest ? 3 : 4,
      tags: isTest ? ['white_check_mark'] : ['rotating_light'],
    };
    try {
      const r = await fetch('https://ntfy.sh/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (isTest) toast(r.ok ? '테스트 알림을 보냈어요 — 폰 ntfy 앱을 확인해 보세요' : '알림 전송 실패', r.ok ? '' : 'warn');
    } catch (e) {
      if (isTest) toast('알림 서버에 닿지 않아요 (네트워크 확인)', 'warn');
    }
  },

  /* ── 경고음 ── */
  startSiren() {
    if (this.siren) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.value = 880;
      gain.gain.value = 0.0001;
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      gain.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + 0.1);
      let up = true;
      const iv = setInterval(() => { osc.frequency.setTargetAtTime(up ? 1180 : 760, ctx.currentTime, 0.05); up = !up; }, 420);
      const stopT = setTimeout(() => this.stopSiren(), 3000);
      this.siren = { ctx, osc, gain, iv, stopT };
      q('sSiren').classList.add('warn');
    } catch (e) { console.warn(e); }
  },
  stopSiren() {
    q('sSiren').classList.remove('warn');
    if (!this.siren) return;
    const { ctx, osc, gain, iv, stopT } = this.siren;
    this.siren = null;
    clearInterval(iv); clearTimeout(stopT);
    try { gain.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.05); } catch {}
    setTimeout(() => { try { osc.stop(); ctx.close(); } catch {} }, 220);
  },

  /* ── 화면 꺼짐 방지 ── */
  async acquireWakeLock() {
    try {
      if (!('wakeLock' in navigator)) {
        q('sWatchBadge').textContent = '화면 유지 미지원';
        q('sWatchBadge').className = 'badge warm';
        return;
      }
      this.wakeLock = await navigator.wakeLock.request('screen');
      q('sWatchBadge').textContent = '화면 유지 중';
      q('sWatchBadge').className = 'badge safe';
      this.wakeLock.addEventListener('release', () => {
        q('sWatchBadge').textContent = '화면 유지 해제됨';
        q('sWatchBadge').className = 'badge warm';
      });
    } catch (e) {
      q('sWatchBadge').textContent = '화면 유지 실패';
      q('sWatchBadge').className = 'badge warm';
    }
  },

  /* ── UI ── */
  setConn(text, cls) {
    const box = q('sConn');
    box.className = 'conn ' + cls;
    box.querySelector('.conn-text').textContent = text;
    const chip = q('sLiveChip');
    if (chip) chip.textContent = this.conns.size ? '송출 중' : '대기';
  },
  renderMeters() {
    const lv = this.lv;
    setBar('svSnd', 'sbSnd', 'smkSnd', lv.snd, thresholdFor(this.sens.snd));
    setBar('svMot', 'sbMot', 'smkMot', lv.mot, thresholdFor(this.sens.mot));
    setBar('svVib', 'sbVib', 'smkVib', lv.vib, thresholdFor(this.sens.vib));
  },
};

/* ══════════════════════════════════════════════════════════════
   모니터 (확인용 휴대폰)
   ══════════════════════════════════════════════════════════════ */
const Monitor = {
  active: false,
  slot: null, pw: '', targetId: '', peer: null, conn: null,
  call: null, connected: false, connecting: false,
  audioOn: false, demo: false, demoRAF: null, demoTimers: [],
  rtt: null, timers: [],
  sens: loadSens(), ntfy: store.get('ntfy', ''),
  log: [], lastTel: 0, alertUntil: 0,
  retries: 0,

  async start(slot, pw) {
    if (this.active) this.stop();
    this.home = loadHome();
    if (!this.home) { renderGate(); show('gate'); return; }
    this.active = true;
    this.slot = slot; this.pw = pw;
    this.sens = loadSens();
    this.ntfy = store.get('ntfy', '');
    this.log = store.get('mlog:' + slot.id, []);
    q('mSlotLabel').textContent = slotLabel(slot);
    q('mEmptyTitle').textContent = '공기계를 기다리는 중…';
    q('mEmptyDesc').innerHTML = `공기계에서 <b>같은 집 코드 · 같은 칸 · 같은 비밀번호</b>로 📡 센서를 켜 두세요.`;
    q('mEmpty').hidden = false;
    q('remoteVideo').srcObject = null;
    q('mAudioBtn').textContent = '🔇 소리 켜기';
    q('mAudioBtn').classList.remove('on');
    q('mNtfyChip').innerHTML = `<span class="chip-ico">🔔</span><span>${this.ntfy ? '알림 ' + this.ntfy.slice(0, 10) : '알림 꺼짐'}</span>`;
    this.renderLog();
    this.setStatus('연결 중…', 'warn');
    show('monitor');
    this.startPeer();
    this.timers.push(setInterval(() => this.ping(), 3000));
    this.timers.push(setInterval(() => this.checkStale(), 1000));
    this.timers.push(setInterval(() => this.tryConnect(), 3000));
  },

  stop() {
    if (!this.active) return;
    this.active = false;
    this.timers.forEach(clearInterval); this.timers = [];
    this.exitDemo();
    try { this.peer && this.peer.destroy(); } catch {}
    this.peer = null; this.conn = null; this.call = null; this.connected = false; this.connecting = false;
    q('remoteVideo').srcObject = null;
  },

  setStatus(text, cls) {
    const box = q('mConn');
    box.className = 'conn ' + cls;
    box.querySelector('.conn-text').textContent = text;
  },

  async startPeer() {
    let Peer;
    try { Peer = await waitForPeer(); }
    catch { this.setStatus('연결 모듈 로드 실패', 'warn'); return; }
    this.targetId = await derivePeerId(this.slot.id, this.pw, this.home);

    const p = new Peer(undefined, { config: ICE, debug: 0 });
    this.peer = p;
    p.on('open', () => { this.setStatus('공기계 찾는 중…', 'warn'); this.tryConnect(); });
    p.on('call', (call) => {
      this.call = call;
      call.answer();
      call.on('stream', (stream) => this.attach(stream));
      call.on('close', () => { this.setStatus('영상 끊김', 'warn'); });
    });
    p.on('disconnected', () => { try { p.reconnect(); } catch {} this.setStatus('서버 재연결 중…', 'warn'); });
    p.on('error', (err) => {
      if (err.type === 'peer-unavailable') {
        this.setStatus('공기계가 아직 꺼져 있어요', 'warn');
        setTimeout(() => this.tryConnect(), 2500);
      } else if (err.type === 'network' || err.type === 'server-error') {
        this.setStatus('서버 재연결 중…', 'warn');
      } else {
        console.warn('[peer]', err.type, err);
      }
    });
  },

  tryConnect() {
    if (!this.active || this.demo) return;
    if (!this.peer || !this.peer.open) return;
    if (this.connected || this.connecting) return;
    if (this.conn && this.conn.open) return;
    if (this.conn) { try { this.conn.close(); } catch {} }
    this.connecting = true;
    this.retries++;
    let conn;
    try { conn = this.peer.connect(this.targetId, { reliable: true }); }
    catch (e) { this.connecting = false; return; }
    this.conn = conn;
    conn.on('open', () => {
      this.connecting = false;
      this.connected = true;
      this.setStatus('연결됨', 'ok');
      q('mEmpty').hidden = true;
      try { conn.send({ cmd: 'hello' }); } catch {}
      this.syncSettings();
      if (navigator.vibrate) navigator.vibrate(20);
      // 영상이 늦게 오면 한 번 더 요청
      setTimeout(() => {
        if (this.connected && !q('remoteVideo').srcObject) { try { conn.send({ cmd: 'hello' }); } catch {} }
      }, 5000);
    });
    conn.on('data', (d) => this.onData(d));
    conn.on('close', () => {
      this.connected = false; this.connecting = false;
      this.setStatus('연결 끊김 · 다시 시도 중', 'warn');
      setTimeout(() => this.tryConnect(), 1200);
    });
    conn.on('error', () => { this.connecting = false; });
    // 8초 안에 열리지 않으면 버리고 새로 시도
    setTimeout(() => {
      if (this.connected) return;
      this.connecting = false;
      try { conn.close(); } catch {}
    }, 8000);
  },

  attach(stream) {
    const v = q('remoteVideo');
    v.srcObject = stream;
    v.muted = !this.audioOn;
    q('mEmpty').hidden = true;
    v.play().catch(() => {
      toast('화면을 한 번 눌러 주세요');
    });
    this.setStatus('연결됨', 'ok');
  },

  onData(d) {
    if (!d || typeof d !== 'object') return;
    if (d.n === 't') this.renderTelemetry(d);
    else if (d.n === 'ev') this.onEvent(d);
    else if (d.n === 'pong') this.rtt = Math.max(0, Date.now() - d.ts);
    else if (d.n === 'hi') {
      if (d.sens) { this.sens = { ...this.sens, ...d.sens }; syncSensUI(); }
      if (typeof d.ntfy === 'boolean') this.setNtfyChip(d.ntfy);
      if (d.cam) q('mCamBadge').textContent = d.cam === 'user' ? '전면 카메라' : '후면 카메라';
    } else if (d.n === 'ack' && d.what === 'ntfy') {
      this.setNtfyChip(!!d.ok);
      toast(d.ok ? '알림 토픽을 공기계에 저장했어요' : '토픽 이름을 확인해 주세요', d.ok ? '' : 'warn');
    }
  },

  renderTelemetry(d) {
    this.lastTel = Date.now();
    const lv = d.lv || {};
    setBar('vSnd', 'bSnd', 'mkSnd', lv.snd || 0, thresholdFor(this.sens.snd));
    setBar('vMot', 'bMot', 'mkMot', lv.mot || 0, thresholdFor(this.sens.mot));
    setBar('vVib', 'bVib', 'mkVib', lv.vib || 0, thresholdFor(this.sens.vib));
    setBar('vLight', 'bLight', null, lv.light || 0, null, true);

    // 소리 배지
    const th = thresholdFor(this.sens.snd);
    const badge = q('mSoundBadge');
    if ((lv.snd || 0) >= th) { badge.textContent = '소리 감지됨!'; badge.className = 'badge alert'; }
    else if ((lv.snd || 0) >= th * 0.6) { badge.textContent = '작은 소리'; badge.className = 'badge warm'; }
    else { badge.textContent = '조용함'; badge.className = 'badge safe'; }

    if (d.cam) q('mCamBadge').textContent = d.cam === 'user' ? '전면 카메라' : '후면 카메라';
    if (d.torch) q('mCamBadge').textContent += ' · 🔦';

    // 배터리
    const chip = q('mBatteryChip');
    if (d.bat && d.bat.level != null) {
      const pct = Math.round(d.bat.level * 100);
      chip.innerHTML = `<span class="chip-ico">${d.bat.charging ? '⚡' : '🔋'}</span><span>${pct}%${d.bat.charging ? ' 충전 중' : ''}</span>`;
      chip.className = 'chip' + (pct <= 15 && !d.bat.charging ? ' bad' : pct <= 30 && !d.bat.charging ? ' warn' : '');
    } else {
      chip.innerHTML = '<span class="chip-ico">🔋</span><span>–</span>';
      chip.className = 'chip';
    }

    // 지연
    q('mDelayChip').innerHTML = `<span class="chip-ico">⚡</span><span>${this.rtt != null ? this.rtt + 'ms' : '–'}</span>`;
  },

  checkStale() {
    if (!this.connected || this.demo) return;
    if (this.lastTel && Date.now() - this.lastTel > 4000) this.setStatus('신호 지연…', 'warn');
    else if (this.connected) this.setStatus('연결됨', 'ok');
  },

  onEvent(d) {
    const ev = { type: d.type, ts: d.ts || Date.now(), level: d.level || 0, img: d.img || null };
    this.log.unshift(ev);
    this.log = this.log.slice(0, MAX_LOG);
    if (!this.demo) store.set('mlog:' + this.slot.id, this.log.slice(0, 12));
    this.renderLog();
    this.alertUntil = Date.now() + 2500;
    if (ev.type !== 'snap' && navigator.vibrate) navigator.vibrate([60, 40, 60]);
    if (ev.type !== 'snap') this.notify(ev);
    if (ev.type === 'snap') toast('스냅샷 도착');
  },

  notify(ev) {
    if (!('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    if (!document.hidden) return;
    const names = { snd: '소리가 감지됐어요', mot: '움직임이 감지됐어요', vib: '진동 · 문 열림', light: '밝기 변화' };
    try {
      new Notification('룸가드 · ' + slotLabel(this.slot), { body: `${names[ev.type] || '감지'} (${ev.level}%)`, tag: 'rg-' + ev.ts, icon: './icons/icon-192.png' });
    } catch {}
  },

  renderLog() {
    const ul = q('mTimeline');
    if (!this.log.length) { ul.innerHTML = '<li class="empty">아직 감지된 일이 없어요.</li>'; return; }
    ul.innerHTML = this.log.slice(0, 20).map(logItemHTML).join('');
    bindThumbs(ul);
  },

  ping() {
    if (this.conn && this.conn.open) { try { this.conn.send({ cmd: 'ping', ts: Date.now() }); } catch {} }
  },

  send(obj) {
    if (this.demo) { toast('데모 화면에서는 실제 제어가 안 돼요'); return false; }
    if (this.conn && this.conn.open) { try { this.conn.send(obj); return true; } catch {} }
    toast('공기계가 연결돼 있지 않아요', 'warn');
    return false;
  },

  syncSettings() {
    this.send({ cmd: 'set', sens: this.sens });
    this.send({ cmd: 'ntfy', topic: this.ntfy });
  },

  setNtfyChip(on) {
    q('mNtfyChip').innerHTML = `<span class="chip-ico">🔔</span><span>${on ? '알림 켜짐' : '알림 꺼짐'}</span>`;
    q('mNtfyChip').className = 'chip' + (on ? '' : '');
  },

  /* ── 데모 ── */
  startDemo() {
    this.demo = true;
    this.lastTel = 0;
    q('mDemoFlag').hidden = false;
    q('mEmpty').hidden = true;
    this.setStatus('데모 화면', 'warn');
    const c = document.createElement('canvas');
    c.width = 720; c.height = 960;
    const cx = c.getContext('2d');
    let t = 0;
    const draw = () => {
      t += 0.016;
      const g = cx.createLinearGradient(0, 0, 0, 960);
      g.addColorStop(0, '#0a1016'); g.addColorStop(1, '#05080b');
      cx.fillStyle = g; cx.fillRect(0, 0, 720, 960);
      // 방 창문 느낌
      cx.strokeStyle = 'rgba(120,150,180,.18)'; cx.lineWidth = 3;
      cx.strokeRect(80, 120, 260, 200);
      // 움직이는 형체
      const x = 360 + Math.sin(t) * 200, y = 500 + Math.cos(t * 0.8) * 120;
      const rg = cx.createRadialGradient(x, y, 10, x, y, 160);
      rg.addColorStop(0, 'rgba(74,222,128,.35)'); rg.addColorStop(1, 'rgba(74,222,128,0)');
      cx.fillStyle = rg; cx.beginPath(); cx.arc(x, y, 160, 0, 7); cx.fill();
      cx.fillStyle = 'rgba(200,220,240,.55)';
      cx.beginPath(); cx.ellipse(x, y, 46, 96, 0, 0, 7); cx.fill();
      cx.fillStyle = 'rgba(255,255,255,.28)';
      cx.font = '600 26px -apple-system, sans-serif';
      cx.fillText('DEMO · ' + clock(), 40, 920);
      this.demoRAF = requestAnimationFrame(draw);
    };
    draw();
    const stream = c.captureStream(20);
    const v = q('remoteVideo');
    v.srcObject = stream; v.muted = !this.audioOn; v.play().catch(() => {});
    this.setStatus('데모 · 연결 아님', 'warn');

    const gen = () => {
      const now = Date.now();
      const s = 30 + Math.sin(now / 900) * 22 + Math.random() * 14;
      const m = 12 + Math.sin(now / 1400) * 10 + Math.random() * 10;
      const vb = Math.random() < 0.1 ? 55 + Math.random() * 30 : 6 + Math.random() * 8;
      this.renderTelemetry({ n: 't', lv: { snd: s, mot: m, vib: vb, light: 22 }, bat: { level: 0.72, charging: true }, cam: 'environment', torch: false });
    };
    gen();
    this.demoTimers.push(setInterval(gen, 300));
    setTimeout(() => {
      if (!this.demo) return;
      this.onEvent({ type: 'mot', ts: Date.now() - 60000, level: 62, img: null });
    }, 4000);
  },

  exitDemo() {
    this.demo = false;
    this.demoTimers.forEach(clearInterval); this.demoTimers = [];
    if (this.demoRAF) cancelAnimationFrame(this.demoRAF);
    this.demoRAF = null;
    q('mDemoFlag').hidden = true;
    q('mEmpty').hidden = false;
    q('remoteVideo').srcObject = null;
  },
};

/* ══════════════════════════════════════════════════════════════
   공용 UI
   ══════════════════════════════════════════════════════════════ */
function setBar(valId, barId, markId, value, threshold, noClass) {
  const pct = clamp(Math.round(value), 0, 100);
  const bar = q(barId);
  if (!bar) return;
  bar.style.width = pct + '%';
  const v = q(valId);
  if (v) v.textContent = pct + '%';
  if (markId) {
    const mk = q(markId);
    if (mk) {
      if (threshold != null) { mk.style.left = clamp(Math.round(threshold), 0, 99) + '%'; mk.hidden = false; }
      else mk.hidden = true;
    }
  }
  if (!noClass) {
    const meter = bar.closest('.meter');
    const hot = threshold != null && value >= threshold;
    meter.classList.toggle('hot', hot);
    meter.classList.toggle('warm', !hot && threshold != null && value >= threshold * 0.6);
  }
}

const TYPE_META = {
  snd: { ico: '🔊', label: '소리 감지', cls: 'warm' },
  mot: { ico: '🎥', label: '움직임 감지', cls: '' },
  vib: { ico: '📳', label: '진동 · 문 열림', cls: 'alert' },
  snap: { ico: '📸', label: '스냅샷', cls: '' },
  test: { ico: '🔔', label: '테스트', cls: '' },
};
function logItemHTML(ev) {
  const meta = TYPE_META[ev.type] || { ico: '•', label: '감지', cls: '' };
  const thumb = ev.img
    ? `<img class="tl-thumb" src="${ev.img}" alt="" data-img="${ev.ts}">`
    : `<div class="tl-ph">${meta.ico}</div>`;
  const lvl = ev.type === 'snap' || ev.type === 'test' ? '' : ` · ${ev.level}%`;
  return `<li>${thumb}
    <div class="tl-body">
      <div class="tl-title ${meta.cls}">${meta.label}${lvl}</div>
      <div class="tl-time">${dayClock(ev.ts)}</div>
    </div></li>`;
}
function bindThumbs(root) {
  root.querySelectorAll('li').forEach((li) => {
    const img = li.querySelector('[data-img]');
    if (!img) return;
    li.style.cursor = 'pointer';
    li.addEventListener('click', () => {
      const time = li.querySelector('.tl-time');
      openViewer(img.getAttribute('src'), time ? time.textContent : '');
    });
  });
}

/* 이미지 크게 보기 */
function openViewer(src, meta = '') {
  q('viewerImg').src = src;
  q('viewerSave').href = src;
  q('viewerMeta').textContent = meta || dayClock(Date.now());
  q('viewer').hidden = false;
}
q('viewerClose').addEventListener('click', () => { q('viewer').hidden = true; q('viewerImg').src = ''; });
q('viewer').addEventListener('click', (e) => { if (e.target.id === 'viewer') { q('viewer').hidden = true; } });

/* ── 모니터 버튼 ── */
q('mAudioBtn').addEventListener('click', async () => {
  const v = q('remoteVideo');
  Monitor.audioOn = !Monitor.audioOn;
  v.muted = !Monitor.audioOn;
  if (Monitor.audioOn) {
    try { await v.play(); } catch {}
    q('mAudioBtn').textContent = '🔊 소리 켜짐';
    q('mAudioBtn').classList.add('on');
  } else {
    q('mAudioBtn').textContent = '🔇 소리 켜기';
    q('mAudioBtn').classList.remove('on');
  }
});
q('mSnapBtn').addEventListener('click', () => Monitor.send({ cmd: 'snap' }));
q('cSnap').addEventListener('click', () => Monitor.send({ cmd: 'snap' }));
q('mFullBtn').addEventListener('click', async () => {
  const el = q('mStage');
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await el.requestFullscreen();
  } catch { toast('전체화면을 쓸 수 없어요'); }
});
q('mDemoBtn').addEventListener('click', () => Monitor.startDemo());
q('cCam').addEventListener('click', () => Monitor.send({ cmd: 'cam' }));
q('cTorch').addEventListener('click', () => {
  const btn = q('cTorch');
  const on = !btn.classList.contains('on');
  if (Monitor.send({ cmd: 'torch', on })) btn.classList.toggle('on', on);
});
q('cSiren').addEventListener('click', () => {
  Monitor.send({ cmd: 'siren', on: true });
  toast('공기계에서 경고음이 울려요');
});
q('cSens').addEventListener('click', () => openSheet('sens'));
q('cBell').addEventListener('click', () => openSheet('bell'));
q('mClearLog').addEventListener('click', () => {
  Monitor.log = [];
  store.set('mlog:' + Monitor.slot.id, []);
  Monitor.renderLog();
});

/* ── 센서 버튼 ── */
q('sPermBtn').addEventListener('click', async () => {
  await Sensor.startCamera(Sensor.facing);
});
q('sCam').addEventListener('click', () => Sensor.switchCamera());
q('sTorch').addEventListener('click', () => Sensor.setTorch(!Sensor.torch));
q('sSiren').addEventListener('click', () => {
  if (Sensor.siren) Sensor.stopSiren(); else Sensor.startSiren();
});
q('sSens').addEventListener('click', () => openSheet('sens'));
q('sBell').addEventListener('click', () => openSheet('bell'));
q('sMotion').addEventListener('click', async () => { await Sensor.requestMotionPermission(false); });
q('sAudioBtn').addEventListener('click', () => { if (!Sensor.hasAudio) Sensor.enableAudio(); });
q('sSettingsBtn').addEventListener('click', () => openSheet('all'));
q('mSettingsBtn').addEventListener('click', () => openSheet('all'));

/* ── 스텔스 ── */
let stealthTap = 0, stealthPress = null, stealthHintTimer = null;
function enterStealth() {
  Sensor.stealthOn = true;
  const el = q('stealth');
  el.hidden = false;
  el.classList.remove('faded');
  clearTimeout(stealthHintTimer);
  stealthHintTimer = setTimeout(() => el.classList.add('faded'), 2200);
}
function exitStealth() {
  Sensor.stealthOn = false;
  q('stealth').hidden = true;
  clearTimeout(stealthHintTimer);
}
q('sStealthBtn').addEventListener('click', enterStealth);
q('stealth').addEventListener('click', () => {
  const el = q('stealth');
  const now = Date.now();
  if (now - stealthTap < 700) { exitStealth(); return; }
  stealthTap = now;
  el.classList.remove('faded');
  clearTimeout(stealthHintTimer);
  stealthHintTimer = setTimeout(() => el.classList.add('faded'), 1400);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !q('stealth').hidden) exitStealth();
});
q('stealth').addEventListener('touchstart', () => {
  stealthPress = setTimeout(exitStealth, 900);
}, { passive: true });
q('stealth').addEventListener('touchend', () => clearTimeout(stealthPress));
q('stealth').addEventListener('mousedown', () => { stealthPress = setTimeout(exitStealth, 900); });
q('stealth').addEventListener('mouseup', () => clearTimeout(stealthPress));

/* ── 설정 시트 ── */
function syncSensUI() {
  const s = Monitor.active ? Monitor.sens : Sensor.sens;
  q('sensSnd').value = s.snd; q('sensSndVal').textContent = s.snd;
  q('sensMot').value = s.mot; q('sensMotVal').textContent = s.mot;
  q('sensVib').value = s.vib; q('sensVibVal').textContent = s.vib;
}
function openSheet(focus) {
  const isSensor = q('view-sensor').classList.contains('active');
  q('bellSection').hidden = isSensor;
  q('sheetHelp').innerHTML = isSensor
    ? '공기계가 카메라·마이크를 켜고, 확인용 폰이 같은 집 코드 + 같은 칸 + 같은 비밀번호로 들어오면 영상과 감지 신호가 오갑니다. 화면을 켜 둔 채 충전기에 꽂아 두세요.'
    : '확인용 폰은 공기계를 찾는 동안 자동으로 다시 시도합니다. 카메라는 공기계에서만 켜지고, 영상은 두 기기 사이로만 오갑니다.';
  syncSensUI();
  syncSlotNameInputs();
  updateHomeUI();
  q('ntfyInput').value = Sensor.ntfy || Monitor.ntfy || '';
  q('ntfySuggest').textContent = suggestTopic();
  updateConnInfo();
  updateNotifUI();
  q('settingsSheet').hidden = false;
  if (focus === 'bell') setTimeout(() => q('ntfyInput').focus(), 240);
}
function closeSheet() { q('settingsSheet').hidden = true; }
q('settingsSheet').addEventListener('click', (e) => { if (e.target.matches('[data-close-sheet]')) closeSheet(); });

function updateConnInfo() {
  const parts = [];
  if (Monitor.active && Monitor.slot) parts.push(`칸: ${slotLabel(Monitor.slot)} (${Monitor.slot.id})`);
  if (Sensor.active && Sensor.slot) parts.push(`칸: ${slotLabel(Sensor.slot)} (${Sensor.slot.id})`);
  const id = Sensor.peerId || Monitor.targetId;
  if (id) parts.push(`연결 주소: ${id.slice(0, 8)}…${id.slice(-4)}`);
  if (Monitor.active) parts.push(Monitor.connected ? '연결됨' : '연결 대기');
  if (Sensor.active) parts.push(`연결된 확인용 폰 ${Sensor.conns.size}대`);
  q('connInfo').textContent = parts.length ? parts.join(' · ') : '아직 연결 전이에요.';
}

function suggestTopic() {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let s = 'room-';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
q('ntfyRandom').addEventListener('click', () => {
  q('ntfyInput').value = q('ntfySuggest').textContent;
});

function applySens(kind, val) {
  val = clamp(Math.round(val), 0, 100);
  q('sens' + kind + 'Val').textContent = val;
  const key = kind.toLowerCase();
  if (Sensor.active) { Sensor.sens[key] = val; store.set('sens', Sensor.sens); }
  if (Monitor.active) {
    Monitor.sens[key] = val; store.set('sens', Monitor.sens);
    Monitor.send({ cmd: 'set', sens: Monitor.sens });
  }
  if (!Sensor.active && !Monitor.active) { const s = loadSens(); s[key] = val; store.set('sens', s); }
}
['snd', 'mot', 'vib'].forEach((k) => {
  const id = 'sens' + k.charAt(0).toUpperCase() + k.slice(1);
  q(id).addEventListener('input', (e) => {
    q(id + 'Val').textContent = e.target.value;
  });
  q(id).addEventListener('change', (e) => applySens(k.charAt(0).toUpperCase() + k.slice(1), e.target.value));
});

q('ntfySave').addEventListener('click', () => {
  const v = q('ntfyInput').value.trim();
  if (v && !/^[A-Za-z0-9_-]{3,64}$/.test(v)) { toast('영문·숫자·-·_ 만, 3자 이상으로 만들어 주세요', 'warn'); return; }
  if (Sensor.active) { Sensor.ntfy = v; store.set('ntfy', v); toast(v ? '알림 토픽 저장됨' : '알림 꺼짐'); }
  if (Monitor.active) { Monitor.ntfy = v; store.set('ntfy', v); Monitor.send({ cmd: 'ntfy', topic: v }); Monitor.setNtfyChip(!!v); toast(v ? '공기계에 알림 토픽을 보냈어요' : '알림 꺼짐'); }
  if (!Sensor.active && !Monitor.active) { store.set('ntfy', v); toast('저장됨'); }
  updateTopicHint(v);
});
q('ntfyTest').addEventListener('click', async () => {
  const v = q('ntfyInput').value.trim();
  if (!v) { toast('토픽 이름이 필요해요', 'warn'); return; }
  if (Monitor.active && Monitor.connected) { Monitor.send({ cmd: 'ntfy', topic: v }); setTimeout(() => Monitor.send({ cmd: 'ntfytest' }), 350); toast('테스트 알림을 보냈어요'); return; }
  if (Sensor.active) {
    Sensor.ntfy = v; store.set('ntfy', v);
    Sensor.ntfySend({ type: 'test', ts: Date.now(), level: 0 }, true);
    return;
  }
  toast('공기계가 켜져 있어야 테스트할 수 있어요', 'warn');
});
function updateTopicHint(v) {
  q('mNtfyChip').innerHTML = `<span class="chip-ico">🔔</span><span>${v ? '알림 ' + v.slice(0, 10) : '알림 꺼짐'}</span>`;
}

function updateNotifUI() {
  if (!('Notification' in window)) {
    q('notifBtn').textContent = '이 브라우저는 지원 안 함';
    q('notifBtn').disabled = true;
    return;
  }
  const p = Notification.permission;
  q('notifBtn').textContent = p === 'granted' ? '알림 허용됨' : p === 'denied' ? '알림이 차단됨 (설정에서 허용)' : '브라우저 알림 허용';
  q('notifBtn').disabled = p === 'denied';
  q('notifNote').textContent = p === 'granted'
    ? '화면을 보지 않을 때도 감지 소식을 알려 드려요.'
    : '화면을 보지 않을 때도 감지 소식을 알려 드려요. (ntfy 앱을 쓰면 앱을 닫아도 와요)';
}
q('notifBtn').addEventListener('click', async () => {
  try { await Notification.requestPermission(); } catch {}
  updateNotifUI();
});

q('resetBtn').addEventListener('click', () => {
  ['sens', 'ntfy', 'lastSlot', 'lastRole', 'home', 'homes', 'slotNames'].forEach((k) => store.del(k));
  SLOTS.forEach((s) => { store.del('mlog:' + s.id); store.del('log:' + s.id); });
  applySlotNames();
  syncSlotNameInputs();
  updateHomeUI();
  renderGate();
  toast('이 기기 설정을 지웠어요');
  closeSheet();
});

q('homeChangeBtn').addEventListener('click', () => { closeSheet(); renderGate(); show('gate'); });
q('homeForgetBtn').addEventListener('click', () => {
  const h = loadHome();
  if (!h) { toast('지울 집이 없어요', 'warn'); return; }
  forgetHome(h);
  updateHomeUI();
  renderGate();
  closeSheet();
  goHome();
  toast('이 기기에서 집 코드를 지웠어요');
});

/* ── 도움말 ── */
q('homeHelpBtn').addEventListener('click', () => {
  openSheet('all');
});

/* ── 화면 복귀 시 ── */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (Sensor.active) Sensor.acquireWakeLock();
  if (Monitor.active && Monitor.peer && Monitor.peer.disconnected) { try { Monitor.peer.reconnect(); } catch {} }
  if (Sensor.active && Sensor.peer && Sensor.peer.disconnected) { try { Sensor.peer.reconnect(); } catch {} }
});

/* ── PWA ── */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  });
}

/* ── 시작 ── */
(function boot() {
  applySlotNames();
  syncSlotNameInputs();
  updateHomeUI();
  renderGate();
  renderSlots(store.get('lastRole', 'monitor'));
  // 집 코드가 저장돼 있으면 역할 선택 화면, 없으면 집 코드 화면부터
  if (loadHome()) show('home'); else show('gate');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    // 센서 역할에서 안내
  }
})();

// 디버그용 (콘솔에서 확인)
window.RG = { Sensor, Monitor, SLOTS, derivePeerId };
})();
