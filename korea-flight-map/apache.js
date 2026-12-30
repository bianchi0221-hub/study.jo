/* ============================================================================
 * apache.js — 🚁 AH-64 아파치 공격헬기 모듈 (Korea Flight Sim v3.3)
 *
 * 전투기(스텔스 전투기)의 비행물리·모델·무장·사운드·카메라 코드와 '완전히 분리'된
 * 독립 모듈입니다. index.html의 최소 디스패처가 mode === 'apache'일 때 이 모듈의
 * frame(dt, now)만 호출합니다. 지도/월드(위성·지형·OSM 건물·폭발 풀·OSM 파괴 스윕·
 * HUD 컨테이너)만 host 브리지를 통해 공유합니다.
 *
 * 구성
 *   1. 상수·유틸          2. 스폰 프리셋(서울/역삼 + 협곡 3 + 세계 12)
 *   3. DOM/CSS 주입·입력   4. Web Audio(로터 블레이드 슬랩 루프 + 무기 SFX)
 *   5. 모델(GL8 + 절차적 폴백 + 회전자 4엽 메인·4엽 테일 + 블러 고스트)
 *   6. 무장(M230 30mm 체인건 · 하이드라 70 로켓 · AGM-114 헬파이어 → 공유 전술핵/OSM 파괴)
 *   7. 이지/자동호버 물리   8. 카메라(3인칭 체이스 · 콕핏 · TADS FLIR 조준캠)
 *   9. HUD                10. 공개 API (window.ApacheModule / window.__khs)
 * ========================================================================== */
(function () {
  'use strict';
  if (window.ApacheModule) return;

  var VERSION = 'v1.0';

  /* ==========================================================================
   *  1. 상수 · 유틸
   * ========================================================================== */
  function $(id) { return document.getElementById(id); }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function toRad(d) { return d * Math.PI / 180; }
  function toDeg(r) { return r * 180 / Math.PI; }
  function fmtInt(n) { return Math.round(n).toLocaleString('en-US'); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function approach(cur, tgt, dt, tau) { return cur + (tgt - cur) * (1 - Math.exp(-dt / tau)); }
  function wrap360(h) { return ((h % 360) + 360) % 360; }
  function haversineKm(lat1, lng1, lat2, lng2) {
    var R = 6371.0088, p = Math.PI / 180;
    var dLat = (lat2 - lat1) * p, dLng = (lng2 - lng1) * p;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function destPoint(lat, lng, bearingDeg, distM) {
    var R = 6371008.8, d = distM / R, br = toRad(bearingDeg);
    var p1 = toRad(lat), l1 = toRad(lng);
    var sp2 = Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br);
    var p2 = Math.asin(clamp(sp2, -1, 1));
    var l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * sp2);
    return { lat: toDeg(p2), lng: ((toDeg(l2) + 540) % 360) - 180 };
  }
  var CARD = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  function cardinal(h) { return CARD[Math.round(wrap360(h) / 45) % 8]; }

  /* --- GLB 치수(모델 로컬, glTF Y-up · 기수 -X · 왼쪽 +Z · 1 unit = 8 m) --- */
  var M = {
    SCALE: 8.0,
    GEAR_CLEAR: 0.295 * 8.0,          // 2.36 m — 모델 원점(동체 중심)에서 바퀴 밑면까지
    ROTOR: { fwd: 0.21 * 8.0, up: 2.10, R: 7.15, inner: 0.42, chord: 0.46, thick: 0.07 },
    TAILROTOR: { fwd: -6.96, left: 0.34, up: 0.94, R: 1.32, inner: 0.16, chord: 0.17, thick: 0.045 },
    EYE_COCKPIT: { fwd: 3.15, left: 0, up: 1.16 },
    EYE_TADS: { fwd: 8.05, left: 0, up: -0.30 },
    GUN_MUZZLE: { fwd: 4.2, left: 0, up: -1.45 },
    PYLON: { fwd: 0.6, left: 2.35, up: -0.92 },
    POD_FWD: 2.6
  };

  /* --- 이지/자동호버 물리 튜닝 --- */
  var P = {
    V_FWD_MAX: 80,       // m/s ≈ 288 km/h (최대 전진)
    V_BACK_MAX: 22,      // m/s ≈ 79 km/h (후진)
    V_UP_MAX: 20,        // m/s 상승
    V_DOWN_MAX: 16,      // m/s 하강
    V_SIDE_MAX: 5,       // m/s 미세 옆미끄럼
    TAU_ACC: 1.55,       // 전진 가속 관성 시상수 s
    TAU_BACK: 0.95,
    TAU_REL: 0.55,       // 스틱 놓음 → 자동 호버 제동 시상수 s
    TAU_VUP: 0.45,
    YAW_RATE: 50,        // deg/s 풀스틱 선회
    YAW_TAU: 0.24,
    PITCH_MAX: 17,       // deg (전진 시 기수 아래로)
    ROLL_MAX: 24,        // deg (선회 뱅크)
    ATT_TAU: 0.28,
    DETENT: 0.06,        // 콜렉티브 중앙 호버 디텐트
    COL_DETENT: 0.07,
    LAND_VUP: 6,         // m/s 이하 수직 속도
    LAND_SPEED: 35,      // km/h 이하 수평 속도
    LAND_TILT: 12,       // deg 이하 기울기
    MAX_ALT: 6500,
    STEP: 1 / 60
  };

  /* --- 무장 스펙 --- */
  var WPN = {
    gun: { max: 1200, rate: 0.088, reload: 1.5, autoAfter: 2.2, speed: 880, range: 2200, life: 2.2 },
    rocket: { max: 38, salvo: 2, salvoGap: 0.11, gap: 0.52, reload: 1.7, autoAfter: 2.4, speed0: 130, speedMax: 560, accel: 420, life: 8, range: 4500 },
    hellfire: { max: 16, gap: 0.8, reload: 2.0, autoAfter: 2.5, speed0: 60, speedMax: 460, accel: 168, life: 14, range: 8500 }
  };

  /* ==========================================================================
   *  2. 상태 · 호스트 브리지
   * ========================================================================== */
  var host = null, C = null, viewer = null, scene = null, camera = null, ready = false, active = false;
  var PRESETS = [];
  var dbg = function () { return (host && host.debug) || ''; };

  var S = {
    spawned: false, preset: null,
    lat: 37.5006, lng: 127.0364, altMSL: 260, groundH: 0, agl: 257, pos: null,
    heading: 18, pitchDeg: 0, rollDeg: 0,
    vF: 0, vS: 0, vU: 0, yawRate: 0,
    onGround: false, crashed: false, crashKind: null, respawnAt: 0,
    roofMsl: 0, roofGraceUntil: 0,
    rotorSpin: 0, tailSpin: 0, spinAngle: 0, tailAngle: 0,
    lastLandAt: 0
  };
  var input = { stickX: 0, stickY: 0, col: 0 };
  var keys = {};
  var kcol = 0;
  var view = 'chase';               // chase | cockpit | tads
  var TADS_DOWN_DEG = 6;

  var AX = {};                      // 비행 좌표계 (매 프레임 갱신)
  var scratch = {};
  function initScratch() {
    if (!C) return;
    AX = {
      east: new C.Cartesian3(), north: new C.Cartesian3(), uU: new C.Cartesian3(),
      fwd: new C.Cartesian3(), left: new C.Cartesian3(), upB: new C.Cartesian3()
    };
    scratch = {
      m4a: new C.Matrix4(), m4b: new C.Matrix4(), m3: new C.Matrix3(), m3b: new C.Matrix3(), m3c: new C.Matrix3(),
      q: new C.Quaternion(), qb: new C.Quaternion(),
      v1: new C.Cartesian3(), v2: new C.Cartesian3(), v3: new C.Cartesian3(), v4: new C.Cartesian3(), v5: new C.Cartesian3(),
      carto: new C.Cartographic(), win: new C.Cartesian2()
    };
    bodyQ = new C.Quaternion(0, 0, 0, 1);
  }

  /* ==========================================================================
   *  3. 스폰 프리셋 (🏠 서울 역삼 기본 + 🇰🇷 서울 여의도 + 협곡 3 + 세계 12)
   * ========================================================================== */
  function buildPresets() {
    PRESETS = [
      { id: 'seoul-yeoksam', flag: '🏠', name: '역삼동 강남', full: '서울 역삼동 · 강남', desc: '롯데월드타워·한강 방향 호버 출격', lat: 37.5006, lng: 127.0364, agl: 260, heading: 24, isCity: true, radiusKm: 6, label: '🇰🇷 서울 강남 · 역삼동', toast: '🚁 서울 역삼동 상공 — AH-64 아파치 출격!' },
      { id: 'seoul-yeouido', flag: '🇰🇷', name: '여의도 한강', full: '서울 여의도 · 한강', desc: '63빌딩·한강 다리 위 호버 출격', lat: 37.5252, lng: 126.9290, agl: 190, heading: 70, isCity: true, radiusKm: 6, label: '🇰🇷 서울 여의도 · 한강', toast: '🚁 서울 여의도 한강 상공 — 아파치 출격!' }
    ];
    try {
      var air = host.airborne.list();
      for (var i = 0; i < air.length; i++) {
        var c = air[i];
        PRESETS.push({
          id: c.id, flag: c.flag, name: c.name, full: c.full || ((c.flag || '') + ' ' + c.name + ' (' + (c.desc || '') + ')'),
          desc: c.desc, lat: c.lat, lng: c.lng, alt: c.alt, heading: c.heading,
          isAirborne: true, isWorld: !!c.isWorld, isCanyon: !c.isWorld, radiusKm: c.radiusKm || 30,
          label: c.label, toast: c.toast
        });
      }
    } catch (e) {}
  }
  function presetById(id) {
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) return PRESETS[i];
    return null;
  }
  function nearPreset(lat, lng) {
    var best = null, bd = 1e9;
    for (var i = 0; i < PRESETS.length; i++) {
      var p = PRESETS[i];
      if (!p.isAirborne) continue;
      var d = haversineKm(lat, lng, p.lat, p.lng);
      if (d <= p.radiusKm && d < bd) { bd = d; best = p; }
    }
    return best;
  }

  /* ==========================================================================
   *  4. DOM · CSS 주입 & 입력 바인딩
   * ========================================================================== */
  var domBuilt = false;
  function ensureDom() {
    if (domBuilt) return;
    domBuilt = true;
    var css = document.createElement('style');
    css.id = 'apacheCss';
    css.textContent = [
      '/* ---- apache.js 전용 UI (body.ap-active일 때만) ---- */',
      'body.ap-active #thrCol,body.ap-active #stickCol,body.ap-active #wpnCol,body.ap-active #ccip,body.ap-active #hud,body.ap-active #canopy,body.ap-active #instr,body.ap-active #gVig,body.ap-active #speedfx,body.ap-active #hyperVig,body.ap-active #shockRing{display:none!important}',
      '#apUI{display:none;position:fixed;inset:0;z-index:15;pointer-events:none}',
      'body.ap-active #apUI{display:block}',
      /* v3.3.1: 상단 칩·계기 바를 콤팩트하게 — 좁은 가로 화면에서 🚁 토글이 SPD 계기를 덮지 않게 */
      'body.ap-active .tb-left,body.ap-active .tb-right{gap:4px}',
      'body.ap-active .chip{height:36px;padding:0 10px;font-size:11.5px;border-radius:11px;gap:4px}',
      'body.ap-active .chip.icon{width:36px;padding:0;font-size:15px}',
      'body.ap-active .chip .ic{font-size:13px}',
      /* Apache 계기 바 (전투기 #instr와 같은 자리·같은 모양) */
      '#apHud{position:fixed;z-index:20;left:50%;top:calc(8px + var(--sat));transform:translateX(-50%);height:44px;display:flex;align-items:stretch;gap:4px;padding:3px 7px;border-radius:14px;pointer-events:auto;box-shadow:0 6px 20px rgba(0,0,0,.28);background:var(--glass);border:1px solid var(--line);max-width:calc(100vw - 12px)}',
      '#apHud .ins{min-width:46px;padding:0 4px}',
      '#apHud .ins .val b{font-size:14px}',
      '#apHud .ins .val i{font-size:8px}',
      '#apHud .ins small{font-size:7.5px}',
      '#apHud.tight .ins{min-width:40px;padding:0 2px}',
      '#apHud.tight .ins .val b{font-size:13px}',
      '#apAdi{position:relative;width:30px;height:30px;border-radius:50%;overflow:hidden;flex:0 0 auto;border:1.5px solid rgba(255,255,255,.3);background:#0b1a2e}',
      '#apAdiInner{position:absolute;left:-50%;top:-50%;width:200%;height:200%;background:linear-gradient(180deg,#3b7fd4 0%,#5a9be4 49.4%,#e8f2ff 49.4%,#e8f2ff 50.6%,#7a5a36 50.6%,#5c4126 100%);transform-origin:50% 50%;will-change:transform}',
      '#apAdiMark{position:absolute;left:50%;top:50%;width:20px;height:2px;margin:-1px 0 0 -10px;border-radius:1px;background:#ffd84d;box-shadow:0 0 0 1px rgba(0,0,0,.5)}',
      /* 콜렉티브 (좌측 세로) */
      '#apColCol{position:fixed;z-index:20;left:calc(10px + var(--sal));bottom:calc(14px + var(--sab));width:56px;display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:auto}',
      '#apColTrack{position:relative;width:56px;height:186px;border-radius:16px;touch-action:none;cursor:ns-resize;background:linear-gradient(180deg,rgba(10,16,30,.62),rgba(5,10,20,.5));border:1px solid var(--line);box-shadow:0 6px 20px rgba(0,0,0,.3),inset 0 0 18px rgba(90,150,255,.08)}',
      '#apColTrack::before{content:"";position:absolute;left:50%;top:26px;bottom:24px;width:2px;margin-left:-1px;background:repeating-linear-gradient(180deg,rgba(255,255,255,.22) 0 2px,transparent 2px 12px);pointer-events:none}',
      '#apColDetent{position:absolute;left:5px;right:5px;top:50%;height:2px;margin-top:-1px;background:rgba(134,255,191,.7);border-radius:1px;pointer-events:none;box-shadow:0 0 6px rgba(120,255,180,.55)}',
      '#apColDetent::after{content:"";position:absolute;left:50%;top:-4px;width:8px;height:8px;margin-left:-4px;border-radius:50%;border:1.5px solid rgba(134,255,191,.8)}',
      '#apColKnob{position:absolute;left:4px;right:4px;top:44%;height:20px;border-radius:9px;pointer-events:none;background:linear-gradient(180deg,#eafff4,#7dffbe 60%,#22b573);border:1px solid rgba(255,255,255,.6);box-shadow:0 2px 10px rgba(0,0,0,.5),0 0 12px rgba(90,255,170,.5)}',
      '#apColCol.climb #apColKnob{background:linear-gradient(180deg,#f2fbff,#7cc9ff 60%,#2f8de0);box-shadow:0 2px 10px rgba(0,0,0,.5),0 0 12px rgba(110,200,255,.55)}',
      '#apColCol.descend #apColKnob{background:linear-gradient(180deg,#ffeede,#ffb066 60%,#d9661e);box-shadow:0 2px 10px rgba(0,0,0,.5),0 0 12px rgba(255,150,60,.55)}',
      '.apColLbl{position:absolute;left:0;right:0;text-align:center;font-size:7.5px;font-weight:800;letter-spacing:.3px;color:rgba(255,255,255,.62);pointer-events:none;line-height:1}',
      '.apColLbl.top{top:6px;text-shadow:0 1px 3px rgba(0,0,0,.9)}.apColLbl.bot{bottom:5px;text-shadow:0 1px 3px rgba(0,0,0,.9)}',
      /* v3.3.1: 중앙 디텐트 라벨(호버/+m/s)은 초록 노브에 가리지 않도록 트랙 오른쪽 바깥 칩으로 */
      '.apColLbl.mid{left:100%;right:auto;top:50%;margin:0 0 0 5px;transform:translateY(-50%);text-align:left;white-space:nowrap;color:#c8ffdf;background:rgba(4,10,18,.72);border:1px solid rgba(134,255,191,.42);border-radius:6px;padding:2px 4px;line-height:1.1;box-shadow:0 2px 8px rgba(0,0,0,.45)}',
      '#apColBadge{width:56px;height:34px;border-radius:12px;border:1px solid var(--line);background:var(--glass);color:#dff3ff;font-size:11px;font-weight:900;letter-spacing:.5px;display:flex;align-items:center;justify-content:center}',
      '#apColBadge.hover{color:#9dffcf;border-color:rgba(134,255,191,.6);box-shadow:0 0 12px rgba(90,255,170,.28)}',
      '#apColBadge.gnd{color:#ffd66b;border-color:rgba(255,214,107,.55)}',
      /* 무장 2×2 클러스터 (전투기 #wpnCol과 같은 자리) */
      '#apWpnCol{position:fixed;z-index:21;left:calc(72px + var(--sal));bottom:calc(14px + var(--sab));display:grid;grid-template-columns:78px 78px;grid-auto-rows:48px;gap:5px;pointer-events:none}',
      '#apWpnCol button{pointer-events:auto}',
      /* v3.3.1: 2×2 무장 버튼 콤팩트 — 30mm 체인건 라벨이 버튼 밖으로 잘리지 않게 */
      '#apWpnCol .wBtn{height:48px;padding:0 4px;gap:3px;border-radius:12px}',
      '#apWpnCol .wBtn .wi{font-size:14px;width:16px}',
      '#apWpnCol .wBtn .wt b{font-size:13px}',
      '#apWpnCol .wBtn .wt small{font-size:7.5px;letter-spacing:-.2px}',
      '#apWpnCol .wReload{height:48px;font-size:10.5px;border-radius:12px}',
      /* v3.3.1: 하단 지역 배지는 좌측 무장 클러스터와 겹치지 않게 JS가 빈 공간에 앉힌다 */
      'body.ap-active #locBadge{font-size:10px}',
      'body.ap-active #locBadge #locName{max-width:30vw}',
      /* 사이클릭 스틱 (우측) */
      '#apStickCol{position:fixed;z-index:20;right:calc(10px + var(--sar));bottom:calc(14px + var(--sab));display:flex;flex-direction:column;align-items:flex-end;gap:6px;pointer-events:auto}',
      '#apStick{position:relative;width:120px;height:120px;border-radius:50%;touch-action:none;overflow:hidden;background:radial-gradient(circle at 50% 50%,rgba(26,44,78,.30),rgba(5,10,20,.56));border:1.5px solid rgba(255,255,255,.22);box-shadow:0 8px 26px rgba(0,0,0,.35),inset 0 0 24px rgba(100,170,255,.12)}',
      '#apStick::before{content:"";position:absolute;inset:22%;border-radius:50%;border:1px dashed rgba(255,255,255,.16);pointer-events:none}',
      '#apStickKnob{position:absolute;left:50%;top:50%;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;pointer-events:none;will-change:transform;background:radial-gradient(circle at 35% 30%,#eafff5,#7dffbe 46%,#1f9e68 100%);box-shadow:0 4px 14px rgba(0,40,25,.6),0 0 0 3px rgba(150,255,205,.22)}',
      '#apStickKnob.rel{transition:transform .14s cubic-bezier(.2,.9,.3,1.2)}',
      /* 조준 레티클 (화면 중앙 = 카메라 방향) */
      '#apReticle{position:fixed;z-index:9;left:50%;top:50%;width:44px;height:44px;margin:-22px 0 0 -22px;pointer-events:none}',
      '#apReticle i{position:absolute;display:block;background:rgba(140,255,190,.9);box-shadow:0 0 6px rgba(110,255,180,.5)}',
      '#apReticle .rt-ring{left:50%;top:50%;width:26px;height:26px;margin:-13px 0 0 -13px;background:none;border:1.5px solid rgba(140,255,190,.85);border-radius:50%;box-shadow:0 0 6px rgba(110,255,180,.35)}',
      '#apReticle .rt-dot{left:50%;top:50%;width:4px;height:4px;margin:-2px 0 0 -2px;border-radius:50%}',
      '#apReticle .rt-t{left:50%;top:-2px;width:2px;height:10px;margin-left:-1px}',
      '#apReticle .rt-b{left:50%;bottom:-2px;width:2px;height:10px;margin-left:-1px}',
      '#apReticle .rt-l{top:50%;left:-2px;height:2px;width:10px;margin-top:-1px}',
      '#apReticle .rt-r{top:50%;right:-2px;height:2px;width:10px;margin-top:-1px}',
      '#apAimLbl{position:fixed;z-index:9;left:50%;top:calc(50% + 28px);transform:translateX(-50%);font-size:10px;font-weight:800;font-family:ui-monospace,Menlo,monospace;color:#a8ffd3;text-shadow:0 1px 3px rgba(0,0,0,.85);pointer-events:none;white-space:nowrap}',
      /* TADS FLIR 오버레이 (초록·호박 야간투시 틴트 + 택티컬 십자선) */
      '#apFlir{position:fixed;inset:0;z-index:7;pointer-events:none;display:none}',
      'body.ap-view-tads #apFlir{display:block}',
      'body.ap-view-tads #cesiumContainer canvas{filter:grayscale(1) sepia(1) hue-rotate(52deg) saturate(2.2) brightness(1.08) contrast(1.14)}',
      'body.ap-view-tads #apReticle,body.ap-view-tads #apAimLbl{display:none}',
      '#apFlir .flScan{position:absolute;inset:0;background:repeating-linear-gradient(0deg,rgba(0,10,4,.20) 0 1px,rgba(0,0,0,0) 1px 3px);opacity:.6}',
      '#apFlir .flVig{position:absolute;inset:0;background:radial-gradient(ellipse at 50% 50%,rgba(30,255,110,0) 46%,rgba(4,34,14,.55) 100%)}',
      '#apFlir .flTint{position:absolute;inset:0;background:radial-gradient(ellipse at 50% 50%,rgba(70,255,130,.05) 30%,rgba(20,120,60,.14) 100%)}',
      '#apFlir .flCrossH{position:absolute;left:8%;right:8%;top:50%;height:1.5px;margin-top:-.75px;background:linear-gradient(90deg,rgba(150,255,190,0) 0%,rgba(150,255,190,.8) 14%,rgba(150,255,190,.8) 40%,rgba(150,255,190,0) 40.5%,rgba(150,255,190,0) 59.5%,rgba(150,255,190,.8) 60%,rgba(150,255,190,.8) 86%,rgba(150,255,190,0) 100%)}',
      '#apFlir .flCrossV{position:absolute;top:14%;bottom:14%;left:50%;width:1.5px;margin-left:-.75px;background:linear-gradient(180deg,rgba(150,255,190,0) 0%,rgba(150,255,190,.8) 14%,rgba(150,255,190,.8) 40%,rgba(150,255,190,0) 40.5%,rgba(150,255,190,0) 59.5%,rgba(150,255,190,.8) 60%,rgba(150,255,190,.8) 86%,rgba(150,255,190,0) 100%)}',
      '#apFlir .flRing{position:absolute;left:50%;top:50%;width:88px;height:88px;margin:-44px 0 0 -44px;border:1.5px solid rgba(150,255,190,.9);border-radius:50%;box-shadow:0 0 8px rgba(90,255,160,.35),inset 0 0 8px rgba(90,255,160,.2)}',
      '#apFlir .flRing::before{content:"";position:absolute;left:50%;top:50%;width:5px;height:5px;margin:-2.5px 0 0 -2.5px;border-radius:50%;background:#d8ffe9;box-shadow:0 0 8px #8dffc0}',
      '#apFlir .flScale{position:absolute;left:50%;top:50%;width:2px;height:120px;margin:-60px 0 0 -1px;background:repeating-linear-gradient(180deg,rgba(150,255,190,.55) 0 1px,rgba(0,0,0,0) 1px 12px);opacity:.7}',
      '#apFlir .flTag{position:absolute;font-size:10px;font-weight:800;letter-spacing:.4px;color:#a8ffd3;text-shadow:0 1px 3px rgba(0,0,0,.9);white-space:nowrap}',
      '#apFlir .flTag.t{left:14px;top:calc(62px + var(--sat))}',
      '#apFlir .flTag.tr{right:14px;top:calc(62px + var(--sat))}',
      '#apFlir .flTag.bl{left:14px;bottom:calc(108px + var(--sab))}',
      '#apFlir .flTag.br{right:14px;bottom:calc(108px + var(--sab))}',
      /* 콕핏 프레임 */
      '#apCockpit{position:fixed;inset:0;z-index:8;pointer-events:none;display:none}',
      'body.ap-view-cockpit #apCockpit{display:block}',
      '.apCn{position:absolute;pointer-events:none}',
      '.apCn.top{left:0;right:0;top:0;height:34px;background:linear-gradient(180deg,rgba(5,8,13,.97) 0%,rgba(10,15,24,.82) 55%,rgba(10,15,24,0) 100%);clip-path:polygon(0 0,100% 0,100% 34%,88% 52%,72% 66%,50% 78%,28% 66%,12% 52%,0 34%)}',
      '.apCn.left{left:0;top:0;bottom:0;width:38px;background:linear-gradient(90deg,rgba(5,8,13,.97) 0%,rgba(10,15,24,.78) 48%,rgba(10,15,24,0) 100%);clip-path:polygon(0 0,100% 0,70% 8%,42% 24%,32% 50%,42% 76%,70% 92%,100% 100%,0 100%)}',
      '.apCn.right{right:0;top:0;bottom:0;width:38px;background:linear-gradient(270deg,rgba(5,8,13,.97) 0%,rgba(10,15,24,.78) 48%,rgba(10,15,24,0) 100%);clip-path:polygon(0 0,100% 0,100% 100%,0 100%,30% 92%,58% 76%,68% 50%,58% 24%,30% 8%)}',
      '.apCn.bow{left:50%;top:0;bottom:0;width:5px;margin-left:-2.5px;opacity:.5;background:linear-gradient(90deg,rgba(4,7,12,0),rgba(8,12,19,.9) 45%,rgba(8,12,19,.9) 55%,rgba(4,7,12,0))}',
      '.apCn.tint{inset:0;box-shadow:inset 0 0 90px rgba(4,10,20,.6)}',
      '#apCkHud{position:absolute;left:50%;bottom:calc(118px + var(--sab));transform:translateX(-50%);font-size:10px;font-weight:800;color:#a8ffd3;text-shadow:0 1px 3px rgba(0,0,0,.9);white-space:nowrap}',
      /* 반응형 */
      '@media (max-height:440px){#apHud{height:42px;padding:2px 6px;gap:3px}#apColTrack{height:172px}#apStick{width:112px;height:112px}#apWpnCol{grid-template-columns:76px 76px;grid-auto-rows:44px;gap:4px}#apWpnCol .wBtn{height:44px}#apWpnCol .wReload{height:44px}}',
      '@media (max-height:370px){#apHud{height:40px}#apHud .ins{min-width:42px;padding:0 3px}#apWpnCol{grid-template-columns:74px 74px;grid-auto-rows:42px}#apWpnCol .wBtn{height:42px}#apWpnCol .wReload{height:42px}}',
      '@media (orientation:portrait){#apHud{top:calc(56px + var(--sat))}#apColCol,#apStickCol,#apWpnCol{bottom:calc(92px + var(--sab))}#apStick{width:116px;height:116px}#apColTrack{height:176px}#apAimLbl{top:calc(50% + 28px)}}'
    ].join('\n');
    document.head.appendChild(css);

    var wrap = document.createElement('div');
    wrap.id = 'apUI';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.innerHTML = [
      '<div id="apReticle" aria-hidden="true"><i class="rt-ring"></i><i class="rt-dot"></i><i class="rt-t"></i><i class="rt-b"></i><i class="rt-l"></i><i class="rt-r"></i></div>',
      '<div id="apAimLbl" class="mono">TGT —</div>',
      '<div id="apFlir" aria-hidden="true">',
      '  <div class="flTint"></div><div class="flScan"></div><div class="flVig"></div>',
      '  <div class="flCrossH"></div><div class="flCrossV"></div><div class="flRing"></div><div class="flScale"></div>',
      '  <div class="flTag t">🎯 TADS · FLIR/DVO · 38°</div>',
      '  <div class="flTag tr mono" id="apFlirRng">RNG —</div>',
      '  <div class="flTag bl mono" id="apFlirPos">—</div>',
      '  <div class="flTag br mono">M230 30mm · AGM-114 · HYDRA 70</div>',
      '</div>',
      '<div id="apCockpit" aria-hidden="true">',
      '  <div class="apCn top"></div><div class="apCn left"></div><div class="apCn right"></div><div class="apCn bow"></div><div class="apCn tint"></div>',
      '  <div id="apCkHud" class="mono">—</div>',
      '</div>',
      '<div id="apHud" class="glass" role="group" aria-label="아파치 비행 계기">',
      '  <div class="ins"><span class="lbl">SPD</span><span class="val"><b id="apSpd">0</b><i>km/h</i></span><small id="apSpdSub">0 kt</small></div>',
      '  <div class="ins"><span class="lbl">ALT</span><span class="val"><b id="apAlt">0</b><i>m</i></span><small id="apAltSub">AGL 0m</small></div>',
      '  <div class="ins"><span class="lbl">V/S</span><span class="val"><b id="apVs">0</b><i>m/s</i></span><small id="apColSub">호버</small></div>',
      '  <div class="ins"><span class="lbl">HDG</span><span class="val"><b id="apHdg">000</b><i>°</i></span><small id="apHdgSub">N</small></div>',
      '  <div class="ins adi-ins"><div id="apAdi" aria-label="인공수평선"><div id="apAdiInner"></div><div id="apAdiMark"></div></div></div>',
      '</div>',
      '<div id="apColCol">',
      '  <div id="apColTrack" role="slider" aria-label="콜렉티브: 위 상승, 가운데 호버, 아래 하강" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="0">',
      '    <div id="apColDetent"></div><div id="apColKnob"></div>',
      '    <div class="apColLbl top">▲ 상승</div><div class="apColLbl mid" id="apColMid">호버</div><div class="apColLbl bot">▼ 하강</div>',
      '  </div>',
      '  <div id="apColBadge">HVR</div>',
      '</div>',
      '<div id="apWpnCol" role="group" aria-label="아파치 무기">',
      '  <button id="apGunBtn" class="wBtn gun" type="button" title="M230 30mm 체인건 연사 (꾹 누르기 · PC G)" aria-label="30mm 체인건 연사"><span class="wi">🔫</span><span class="wt"><b id="apAmmoGun">1200</b><small>30mm 체인건</small></span></button>',
      '  <button id="apRocketBtn" class="wBtn msl" type="button" title="하이드라 70 로켓포 연발 (꾹 누르기 · PC F)" aria-label="하이드라 로켓 발사"><span class="wi">🚀</span><span class="wt"><b id="apAmmoRocket">38</b><small>하이드라 70</small></span></button>',
      '  <button id="apHellfireBtn" class="wBtn agm" type="button" title="AGM-114 헬파이어 — 조준점으로 유도·전술핵급 폭발 (PC B)" aria-label="헬파이어 미사일 발사"><span class="wi">💣</span><span class="wt"><b id="apAmmoHellfire">16</b><small>헬파이어</small></span></button>',
      '  <button id="apReloadBtn" class="wReload" type="button" title="재장전 (PC T)" aria-label="무기 재장전">↻ 재장전</button>',
      '</div>',
      '<div id="apStickCol">',
      '  <div id="apStick" aria-label="사이클릭 스틱: 위 전진, 아래 후진·제동, 좌우 선회">',
      '    <div class="st-axis st-v"></div><div class="st-axis st-h"></div>',
      '    <span class="st-lbl st-up">▲ 전진</span><span class="st-lbl st-dn">▼ 후진</span>',
      '    <span class="st-lbl st-l">◀</span><span class="st-lbl st-r">▶</span>',
      '    <div id="apStickKnob"></div>',
      '  </div>',
      '</div>'
    ].join('');
    document.body.appendChild(wrap);
    bindDom();
  }

  function resetStickKnob() {
    var k = $('apStickKnob'); if (!k) return;
    k.classList.add('rel');
    k.style.transform = 'translate(0px,0px)';
  }
  function colTrackGeom() {
    var tr = $('apColTrack'); var h = (tr && tr.clientHeight) || 186;
    var knob = 20, pad = 20;
    return { h: h, knob: knob, center: (h - knob) / 2, travel: Math.max(10, h / 2 - pad - knob / 2) };
  }
  function updateColUI() {
    var tr = $('apColTrack'), col = $('apColCol'), badge = $('apColBadge'), mid = $('apColMid');
    if (!tr) return;
    var colEff = effectiveCol();
    var g = colTrackGeom();
    var c = clamp(colEff, -1, 1);
    var y = g.center - c * g.travel;
    var knob = $('apColKnob');
    if (knob) knob.style.top = y.toFixed(1) + 'px';
    tr.setAttribute('aria-valuenow', String(Math.round(c * 100)));
    var hov = Math.abs(c) < P.COL_DETENT;
    if (col) {
      col.classList.toggle('hover', hov);
      col.classList.toggle('climb', !hov && c > 0);
      col.classList.toggle('descend', !hov && c < 0);
    }
    if (badge) {
      var gnd = S.onGround && !S.crashed;
      badge.textContent = gnd ? 'GND' : (hov ? 'HVR' : (c > 0 ? 'CLB' : 'DES'));
      badge.classList.toggle('hover', !gnd && hov);
      badge.classList.toggle('gnd', gnd);
    }
    if (mid) mid.textContent = hov ? '호버' : (c > 0 ? '+' + Math.round(c * P.V_UP_MAX) + 'm/s' : Math.round(-c * P.V_DOWN_MAX) + 'm/s↓');
  }

  /* ==========================================================================
   *  v3.3.1 레이아웃 안전장치 — 겹침 0 보장
   *  좁은 가로 화면(예: 844×390)에서 중심 고정된 #apHud·#locBadge가 좌우 칩·무장 버튼과
   *  겹치지 않도록 실제 경계를 재서 빈 공간 안으로 앉힌다.
   * ========================================================================== */
  var LO = { next: 0 };
  function px(v) { return (Math.round(v * 10) / 10) + 'px'; }
  function hudResetInline() {
    var hud = $('apHud');
    if (!hud) return;
    hud.style.left = ''; hud.style.top = ''; hud.style.transform = '';
    hud.classList.remove('tight');
    var b = $('locBadge');
    if (b) { b.style.left = ''; b.style.transform = ''; b.style.maxWidth = ''; }
  }
  function layoutSafety(force) {
    if (!active) return;
    var now = performance.now();
    if (!force && now < LO.next) return;
    LO.next = now + 200;
    var vw = window.innerWidth, vh = window.innerHeight;
    var portrait = vh > vw;
    var lb = document.querySelector('#topbar .tb-left');
    var rb = document.querySelector('#topbar .tb-right');
    var lr = lb ? lb.getBoundingClientRect() : null;
    var rr = rb ? rb.getBoundingClientRect() : null;

    /* --- 1) 상단 계기 바: 좌우 칩 사이 빈 공간 안으로 --- */
    var hud = $('apHud');
    if (hud) {
      hud.style.transform = 'none';
      var hr = hud.getBoundingClientRect();
      var need = (lr && lr.width ? lr.right : 0) + 8;
      var limit = (rr && rr.width ? rr.left : vw) - 8;
      var free = limit - need;
      if (!portrait && free < hr.width && !hud.classList.contains('tight')) {
        hud.classList.add('tight');
        hr = hud.getBoundingClientRect();
      }
      if (portrait) {
        // 세로 모드: CSS 미디어 쿼리가 이미 칩 아래 두 번째 줄에 둔다 — 가로만 가운데 정렬
        hud.style.top = '';
        hud.style.left = px(Math.max(2, (vw - hr.width) / 2));
      } else if (free < hr.width) {
        // 빈 공간이 정말 부족하면 칩 줄 아래 둘째 줄로 내린다 (겹침 0 보장)
        var rowTop = Math.max(lr ? lr.bottom : 0, rr ? rr.bottom : 0) + 6;
        hud.style.top = px(rowTop);
        hud.style.left = px(Math.max(2, (vw - hr.width) / 2));
      } else {
        hud.style.top = '';
        var wantLeft = (vw - hr.width) / 2;
        if (wantLeft + hr.width > limit) wantLeft = limit - hr.width;
        if (wantLeft < need) wantLeft = need;
        hud.style.left = px(wantLeft);
      }
    }

    /* --- 2) 하단 지역 배지: 좌 무장 클러스터 ↔ 우 스틱 사이 빈 공간으로 --- */
    var badge = $('locBadge'), wp = $('apWpnCol'), stc = $('apStickCol');
    if (badge && wp && stc) {
      var wr = wp.getBoundingClientRect(), sr = stc.getBoundingClientRect(), br = badge.getBoundingClientRect();
      var overlapY = br.top < Math.max(wr.bottom, sr.bottom) - 1 && br.bottom > Math.min(wr.top, sr.top) + 1;
      if (overlapY) {
        var gs = wr.right + 8, ge = sr.left - 8;
        var avail = Math.max(120, ge - gs);
        badge.style.transform = 'none';
        badge.style.maxWidth = px(avail);
        var bw = Math.min(br.width, avail);
        badge.style.left = px(gs + Math.max(0, (avail - bw) / 2));
      } else if (badge.style.maxWidth) {
        badge.style.left = ''; badge.style.transform = ''; badge.style.maxWidth = '';
      }
    }
  }

  function bindDom() {
    // --- 콜렉티브 슬라이더 ---
    var tr = $('apColTrack'); var pid = null;
    function setColFromY(cy) {
      var r = tr.getBoundingClientRect();
      var g = colTrackGeom();
      var t = (g.center + 10 - (cy - r.top)) / g.travel;   // 위로 갈수록 +
      t = clamp(t, -1, 1);
      if (Math.abs(t) < P.COL_DETENT + 0.02) t = 0;        // 중앙 호버 디텐트
      input.col = t;
      kcol = 0;
      updateColUI();
    }
    if (tr) {
      tr.addEventListener('pointerdown', function (e) {
        e.preventDefault(); e.stopPropagation();
        ensureAudio(); host.hideHintSoon();
        pid = e.pointerId; try { tr.setPointerCapture(pid); } catch (err) {}
        setColFromY(e.clientY);
      });
      tr.addEventListener('pointermove', function (e) { if (pid === e.pointerId) { e.preventDefault(); setColFromY(e.clientY); } });
      function up(e) { if (pid === e.pointerId) pid = null; }
      tr.addEventListener('pointerup', up); tr.addEventListener('pointercancel', up); tr.addEventListener('lostpointercapture', up);
      tr.addEventListener('wheel', function (e) {
        e.preventDefault();
        var v = clamp(input.col - Math.sign(e.deltaY) * 0.1, -1, 1);
        if (Math.abs(v) < P.COL_DETENT + 0.02) v = 0;
        input.col = v; kcol = 0; updateColUI();
      }, { passive: false });
    }
    // --- 사이클릭 스틱 ---
    var el = $('apStick'), knob = $('apStickKnob'); var spid = null;
    function updStick(e) {
      var r = el.getBoundingClientRect();
      var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      var maxR = r.width / 2 - 23;
      var dx = e.clientX - cx, dy = e.clientY - cy;
      var d = Math.hypot(dx, dy);
      if (d > maxR) { dx *= maxR / d; dy *= maxR / d; }
      knob.classList.remove('rel');
      knob.style.transform = 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)';
      var sx = dx / maxR, sy = -dy / maxR;                 // 위로 밀면 전진(+)
      input.stickX = Math.abs(sx) < P.DETENT ? 0 : sx;
      input.stickY = Math.abs(sy) < P.DETENT ? 0 : sy;
    }
    if (el) {
      el.addEventListener('pointerdown', function (e) {
        e.preventDefault(); e.stopPropagation();
        ensureAudio(); host.hideHintSoon();
        spid = e.pointerId; try { el.setPointerCapture(spid); } catch (err) {}
        updStick(e);
      });
      el.addEventListener('pointermove', function (e) { if (spid === e.pointerId) { e.preventDefault(); updStick(e); } });
      function upS(e) {
        if (spid !== e.pointerId) return;
        spid = null; input.stickX = 0; input.stickY = 0; resetStickKnob();
      }
      el.addEventListener('pointerup', upS); el.addEventListener('pointercancel', upS); el.addEventListener('lostpointercapture', upS);
    }
    // --- 무장 버튼 ---
    function holdBtn(id, key) {
      var b = $(id); if (!b) return;
      var bpid = null;
      b.addEventListener('pointerdown', function (e) {
        e.preventDefault(); e.stopPropagation();
        ensureAudio(); host.hideHintSoon();
        bpid = e.pointerId; try { b.setPointerCapture(bpid); } catch (err) {}
        W.held[key] = true;
        if (key === 'gun') { if (W.gun.cd <= 0) fireGunRound(); }
        else if (key === 'rocket') { if (W.rocket.cd <= 0 && W.rocket.salvoLeft === 0) startRocketSalvo(); }
        else if (key === 'hellfire') { if (W.hellfire.cd <= 0) fireHellfire(); }
      });
      function up(e) { if (bpid === e.pointerId) { bpid = null; W.held[key] = false; } }
      b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('lostpointercapture', up);
      b.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    }
    holdBtn('apGunBtn', 'gun'); holdBtn('apRocketBtn', 'rocket'); holdBtn('apHellfireBtn', 'hellfire');
    var rb = $('apReloadBtn');
    if (rb) rb.addEventListener('click', function (e) { e.stopPropagation(); ensureAudio(); reloadAll(); });

    window.addEventListener('blur', function () {
      keys = {}; input.stickX = 0; input.stickY = 0;
      W.held.gun = false; W.held.rocket = false; W.held.hellfire = false;
      resetStickKnob();
    });
    window.addEventListener('resize', function () { try { layoutSafety(true); } catch (e) {} });
    window.addEventListener('orientationchange', function () { try { setTimeout(function () { layoutSafety(true); }, 240); } catch (e) {} });
  }

  /* ==========================================================================
   *  5. Web Audio — 로터 블레이드 슬랩("두두두두") 루프 + 무기 SFX (파일 0개)
   * ========================================================================== */
  var au = { ctx: null, master: null, comp: null, noise: null, on: true, built: false,
             rotBus: null, osc1: null, osc2: null, lp: null, bodyGain: null, lfo: null, slapDepth: null,
             nBp: null, nGain: null, lfo2: null, lfo2Depth: null,
             whine: null, whineGain: null, windGain: null, windFilt: null, rotorActive: false,
             sfx: { gun: 0, rocket: 0, hellfire: 0, reload: 0 } };
  var AUDIO_MASTER = 0.85;

  function initAudio() {
    if (au.ctx) return;
    var ACtx = window.AudioContext || window.webkitAudioContext;
    if (!ACtx) return;
    try {
      var ctx = new ACtx();
      var master = ctx.createGain(); master.gain.value = 0;
      var comp = ctx.createDynamicsCompressor();
      try { comp.threshold.value = -16; comp.knee.value = 14; comp.ratio.value = 8; comp.attack.value = 0.003; comp.release.value = 0.22; } catch (e0) {}
      master.connect(comp); comp.connect(ctx.destination);
      var len = Math.floor(ctx.sampleRate * 2);
      var buf = ctx.createBuffer(1, len, ctx.sampleRate);
      var d = buf.getChannelData(0);
      for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

      var rotBus = ctx.createGain(); rotBus.gain.value = 0; rotBus.connect(master);

      // (1) 저역 로터 럼블: saw + square → lowpass → bodyGain (LFO로 진폭 변조 = "두두두두")
      var osc1 = ctx.createOscillator(); osc1.type = 'sawtooth'; osc1.frequency.value = 52;
      var osc2 = ctx.createOscillator(); osc2.type = 'square'; osc2.frequency.value = 26;
      var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 240; lp.Q.value = 0.9;
      var bodyGain = ctx.createGain(); bodyGain.gain.value = 0.30;
      osc1.connect(lp); osc2.connect(lp); lp.connect(bodyGain); bodyGain.connect(rotBus);
      // 블레이드 패스 LFO (12~20 Hz): bodyGain.gain = 기준값 + LFO×깊이
      var lfo = ctx.createOscillator(); lfo.type = 'sine'; lfo.frequency.value = 15;
      var slapDepth = ctx.createGain(); slapDepth.gain.value = 0.20;
      lfo.connect(slapDepth); slapDepth.connect(bodyGain.gain);

      // (2) 슬랩 노이즈: bandpass 노이즈 + LFO2
      var nSrc = ctx.createBufferSource(); nSrc.buffer = buf; nSrc.loop = true;
      var nBp = ctx.createBiquadFilter(); nBp.type = 'bandpass'; nBp.frequency.value = 110; nBp.Q.value = 0.7;
      var nGain = ctx.createGain(); nGain.gain.value = 0.10;
      nSrc.connect(nBp); nBp.connect(nGain); nGain.connect(rotBus);
      var lfo2 = ctx.createOscillator(); lfo2.type = 'sine'; lfo2.frequency.value = 15;
      var lfo2Depth = ctx.createGain(); lfo2Depth.gain.value = 0.05;
      lfo2.connect(lfo2Depth); lfo2Depth.connect(nGain.gain);

      // (3) 터빈 휘슬 (조용)
      var whine = ctx.createOscillator(); whine.type = 'sawtooth'; whine.frequency.value = 1700;
      var wf = ctx.createBiquadFilter(); wf.type = 'bandpass'; wf.frequency.value = 1700; wf.Q.value = 6;
      var whineGain = ctx.createGain(); whineGain.gain.value = 0.012;
      whine.connect(wf); wf.connect(whineGain); whineGain.connect(rotBus);

      // (4) 속도 바람
      var wSrc = ctx.createBufferSource(); wSrc.buffer = buf; wSrc.loop = true; wSrc.playbackRate.value = 1.6;
      var windFilt = ctx.createBiquadFilter(); windFilt.type = 'highpass'; windFilt.frequency.value = 800;
      var windGain = ctx.createGain(); windGain.gain.value = 0;
      wSrc.connect(windFilt); windFilt.connect(windGain); windGain.connect(rotBus);

      osc1.start(); osc2.start(); nSrc.start(); lfo.start(); lfo2.start(); whine.start(); wSrc.start();
      au.ctx = ctx; au.master = master; au.comp = comp; au.noise = buf;
      au.rotBus = rotBus; au.osc1 = osc1; au.osc2 = osc2; au.lp = lp; au.bodyGain = bodyGain; au.lfo = lfo; au.slapDepth = slapDepth;
      au.nBp = nBp; au.nGain = nGain; au.lfo2 = lfo2; au.lfo2Depth = lfo2Depth;
      au.whine = whine; au.whineGain = whineGain; au.windGain = windGain; au.windFilt = windFilt;
      au.built = true;
      applyAudioState();
    } catch (e) { au.ctx = null; au.built = false; }
  }
  function applyAudioState() {
    if (!au.ctx) return;
    var t = au.ctx.currentTime;
    try { au.master.gain.setTargetAtTime(au.on ? AUDIO_MASTER : 0.0, t, 0.04); } catch (e) {}
    try { au.rotBus.gain.setTargetAtTime((au.on && au.rotorActive) ? 1.0 : 0.0, t, 0.08); } catch (e) {}
  }
  function ensureAudio() {
    if (!au.ctx) initAudio();
    var ctx = au.ctx;
    if (!ctx) return null;
    try { if (ctx.state !== 'running' && typeof ctx.resume === 'function') ctx.resume(); } catch (e) {}
    applyAudioState();
    return ctx;
  }
  function setRotorActive(on) {
    au.rotorActive = !!on;
    if (!au.ctx) return;
    try { au.rotBus.gain.setTargetAtTime((au.on && au.rotorActive) ? 1.0 : 0.0, au.ctx.currentTime, 0.10); } catch (e) {}
  }
  function sfxOn() { return au.on && au.ctx && au.ctx.state !== 'closed'; }
  function noiseBurst(ctx, t, dur, type, f0, f1, q, peak) {
    try {
      var src = ctx.createBufferSource(); src.buffer = au.noise; src.loop = true;
      var f = ctx.createBiquadFilter(); f.type = type; f.Q.value = q || 0.8;
      f.frequency.setValueAtTime(Math.max(30, f0), t);
      if (f1 && f1 !== f0) f.frequency.exponentialRampToValueAtTime(Math.max(30, f1), t + dur);
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(f); f.connect(g); g.connect(au.master);
      src.start(t, Math.random() * 1.5); src.stop(t + dur + 0.03);
    } catch (e) {}
  }
  function tonePunch(ctx, t, type, f0, f1, dur, peak, glide) {
    try {
      var o = ctx.createOscillator(); o.type = type || 'sine';
      o.frequency.setValueAtTime(Math.max(20, f0), t);
      o.frequency.exponentialRampToValueAtTime(Math.max(16, f1), t + dur * (glide || 0.8));
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.010);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(au.master); o.start(t); o.stop(t + dur + 0.03);
    } catch (e) {}
  }
  function playGun30() {
    au.sfx.gun++;
    if (!sfxOn()) return;
    var ctx = ensureAudio(); if (!ctx || !au.noise) return;
    try {
      var t = ctx.currentTime, v = 0.9 + Math.random() * 0.2;
      // M230 30mm 체인건: 둔탁한 중저역 "둥-둥-" + 기계식 클랙
      noiseBurst(ctx, t, 0.075, 'bandpass', 480 + Math.random() * 120, 260, 0.8, 0.80 * v);
      noiseBurst(ctx, t, 0.060, 'bandpass', 190 + Math.random() * 30, 110, 0.9, 0.68 * v);
      noiseBurst(ctx, t, 0.028, 'highpass', 2600, 1900, 0.7, 0.20 * v);
      tonePunch(ctx, t, 'square', 118 + Math.random() * 22, 42, 0.065, 0.42 * v, 0.9);
    } catch (e) {}
  }
  function playRocketWhoosh() {
    au.sfx.rocket++;
    if (!sfxOn()) return;
    var ctx = ensureAudio(); if (!ctx || !au.noise) return;
    try {
      var t = ctx.currentTime;
      tonePunch(ctx, t, 'sine', 150, 46, 0.22, 0.55, 0.85);
      noiseBurst(ctx, t, 0.55, 'bandpass', 320, 1950, 0.9, 0.72);
      noiseBurst(ctx, t + 0.03, 0.50, 'bandpass', 1500, 260, 0.8, 0.42);
      noiseBurst(ctx, t, 0.10, 'bandpass', 1300, 420, 0.8, 0.62);
    } catch (e) {}
  }
  function playHellfireLaunch() {
    au.sfx.hellfire++;
    if (!sfxOn()) return;
    var ctx = ensureAudio(); if (!ctx || !au.noise) return;
    try {
      var t = ctx.currentTime;
      tonePunch(ctx, t, 'sine', 112, 30, 0.36, 0.98, 0.85);
      noiseBurst(ctx, t, 0.95, 'bandpass', 240, 1700, 0.9, 0.85);
      noiseBurst(ctx, t + 0.02, 0.88, 'bandpass', 1100, 170, 0.8, 0.58);
      noiseBurst(ctx, t, 1.05, 'lowpass', 480, 130, 0.7, 0.70);
      tonePunch(ctx, t, 'sawtooth', 58, 200, 0.75, 0.32, 0.9);
      noiseBurst(ctx, t, 0.09, 'bandpass', 1150, 380, 0.8, 0.72);
    } catch (e) {}
  }
  function playReloadSfx() {
    au.sfx.reload++;
    if (!sfxOn()) return;
    var ctx = ensureAudio(); if (!ctx) return;
    try {
      var t = ctx.currentTime;
      tonePunch(ctx, t, 'square', 620, 480, 0.045, 0.10, 0.9);
      tonePunch(ctx, t + 0.09, 'square', 420, 300, 0.055, 0.12, 0.9);
    } catch (e) {}
  }
  function updateAudio() {
    if (!au.ctx) return;
    if (!au.built) return;
    var t = au.ctx.currentTime;
    var hspd = Math.hypot(S.vF, S.vS);
    var spdN = clamp(hspd / P.V_FWD_MAX, 0, 1);
    var col = Math.abs(effectiveCol());
    var crashed = S.crashed || !active;
    var power = crashed ? 0 : clamp(0.28 + 0.50 * col + 0.42 * spdN + (S.onGround ? -0.10 : 0), 0, 1);
    try {
      var bp = 11.5 + 8.5 * power;
      au.lfo.frequency.setTargetAtTime(bp, t, 0.15);
      au.lfo2.frequency.setTargetAtTime(bp, t, 0.15);
      au.osc1.frequency.setTargetAtTime(46 + 28 * power, t, 0.18);
      au.osc2.frequency.setTargetAtTime(23 + 14 * power, t, 0.18);
      au.lp.frequency.setTargetAtTime(180 + 280 * power, t, 0.18);
      au.bodyGain.gain.setTargetAtTime(crashed ? 0 : (0.13 + 0.24 * power), t, 0.12);
      au.slapDepth.gain.setTargetAtTime(0.09 + 0.21 * power, t, 0.15);
      au.nBp.frequency.setTargetAtTime(82 + 100 * power, t, 0.18);
      au.nGain.gain.setTargetAtTime(crashed ? 0 : (0.04 + 0.13 * power), t, 0.14);
      au.lfo2Depth.gain.setTargetAtTime(0.025 + 0.065 * power, t, 0.15);
      au.whine.frequency.setTargetAtTime(1450 + 750 * power, t, 0.2);
      au.whineGain.gain.setTargetAtTime(crashed ? 0 : (0.006 + 0.014 * power), t, 0.2);
      au.windGain.gain.setTargetAtTime(crashed ? 0 : (0.065 * spdN * spdN), t, 0.25);
    } catch (e) {}
  }
  function toggleSound() {
    ensureAudio();
    if (!au.ctx) { host.showToast('이 브라우저는 Web Audio를 지원하지 않아요'); return; }
    var nv = !au.on;
    au.on = nv;
    applyAudioState();
    try { host.world.setSoundOn(nv); } catch (e) {}
    host.showToast(nv ? '🔊 아파치 사운드 ON — 로터·30mm·로켓·헬파이어' : '🔇 아파치 사운드 OFF', 1500);
  }
  function syncSoundFromHost() {
    au.on = host.world.isSoundOn();
    applyAudioState();
  }

  /* ==========================================================================
   *  6. 모델(GL8) · 회전자 · 절차적 폴백
   * ========================================================================== */
  var apacheModel = null, modelRequested = false, modelFailed = false, modelProcedural = false;
  var fitMat = null, bodyQ = null;   // initScratch()에서 Cesium 로드 후 생성
  var holders = [];              // { ent, pos, quat } — 매 프레임 갱신
  var rot = { hub: null, main: [], ghost: [], tHub: null, tail: [] };
  var procParts = [];

  function dynHolder(opts) {
    // opts: { box: {dimensions, material} } | { cylinder: {...} }
    var h = { pos: new C.Cartesian3(0, 0, 1), quat: new C.Quaternion(0, 0, 0, 1), ent: null };
    opts.position = new C.CallbackProperty(function () { return h.pos; }, false);
    opts.orientation = new C.CallbackProperty(function () { return h.quat; }, false);
    opts.show = false;
    h.ent = viewer.entities.add(opts);
    holders.push(h);
    return h;
  }

  function buildRotorsAndFallback() {
    if (rot.hub) return;
    try {
      // --- 메인 로터 허브(마스트캡) ---
      rot.hub = dynHolder({ cylinder: { length: 0.55, topRadius: 0.32, bottomRadius: 0.46, slices: 18, material: C.Color.fromCssColorString('#1b201a') } });
      // --- 메인 로터 블레이드 4엽 + 블러 고스트 4엽 ---
      var bladeMat = C.Color.fromCssColorString('#23291f');
      var ghostMat = new C.Color(0.09, 0.11, 0.08, 0.17);
      for (var i = 0; i < 4; i++) {
        rot.main.push(dynHolder({ box: { dimensions: new C.Cartesian3(M.ROTOR.R, M.ROTOR.chord, M.ROTOR.thick), material: bladeMat } }));
        rot.ghost.push(dynHolder({ box: { dimensions: new C.Cartesian3(M.ROTOR.R, 1.15, 0.04), material: ghostMat } }));
      }
      // --- 테일 로터 허브 + 4엽 ---
      rot.tHub = dynHolder({ cylinder: { length: 0.36, topRadius: 0.15, bottomRadius: 0.18, slices: 12, material: C.Color.fromCssColorString('#1b201a') } });
      var tMat = C.Color.fromCssColorString('#22281e');
      for (var j = 0; j < 4; j++) {
        rot.tail.push(dynHolder({ box: { dimensions: new C.Cartesian3(M.TAILROTOR.R, M.TAILROTOR.chord, M.TAILROTOR.thick), material: tMat } }));
      }
    } catch (e) { console.warn('apache rotors build', e); }
  }

  function buildProceduralModel() {
    if (modelProcedural) return;
    modelProcedural = true;
    try {
      var parts = [
        { d: [11.5, 2.6, 2.4], o: [0.8, 0, 0.15], c: '#2b3226' },      // 동체
        { d: [4.2, 1.9, 1.15], o: [3.3, 0, 1.05], c: '#10161c' },      // 조종석 캐노피
        { d: [6.5, 0.9, 0.9], o: [-6.3, 0, 0.22], c: '#2b3226' },      // 테일붐
        { d: [1.5, 0.18, 2.0], o: [-8.7, 0, 1.3], c: '#2b3226' },      // 수직미익
        { d: [1.3, 3.4, 0.12], o: [-8.3, 0, 0.3], c: '#2b3226' },      // 수평미익
        { d: [1.6, 5.2, 0.22], o: [-0.2, 0, -0.35], c: '#262d22' },    // 스텁윙
        { d: [2.6, 0.8, 0.8], o: [-0.2, 2.35, -0.95], c: '#20261d' },  // 좌 로켓포드
        { d: [2.6, 0.8, 0.8], o: [-0.2, -2.35, -0.95], c: '#20261d' }, // 우 로켓포드
        { d: [1.1, 0.5, 0.5], o: [1.9, 0, 2.2], c: '#1a1f19' },        // 마스트
        { d: [1.3, 0.7, 0.7], o: [7.3, 0, -0.25], c: '#12161b' },      // TADS 터릿
        { d: [0.55, 0.12, 0.7], o: [2.5, 1.3, -1.95], c: '#151515' },  // 좌 메인기어
        { d: [0.55, 0.12, 0.7], o: [2.5, -1.3, -1.95], c: '#151515' }, // 우 메인기어
        { d: [0.5, 0.12, 0.55], o: [-7.0, 0, -1.85], c: '#151515' }    // 테일휠
      ];
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i];
        var h = dynHolder({ box: { dimensions: new C.Cartesian3(p.d[0], p.d[1], p.d[2]), material: C.Color.fromCssColorString(p.c) } });
        procParts.push({ h: h, off: p.o });
      }
    } catch (e) { console.warn('apache procedural fallback', e); }
  }

  function loadModel() {
    if (modelRequested) return;
    modelRequested = true;
    buildRotorsAndFallback();
    if (!C || !C.Model || !C.Model.fromGltfAsync) { buildProceduralModel(); return; }
    // GLB(CC0, vibeassets): glTF Y-up · 기수 -X · 왼쪽 +Z.
    // Cesium 기본(upAxis Y, forwardAxis Z) 보정: model(x,y,z) → frame(-z,-x,y).
    // 여기에 fitMat = RotZ(-90°)×Scale(8)를 미리 곱하면 model → frame (-x, z, y):
    //   기수(-X) → +X(fwd) · 위(+Y) → +Z(up) · 왼쪽(+Z) → +Y(left) ✓
    fitMat = C.Matrix4.fromTranslationQuaternionRotationScale(
      new C.Cartesian3(0, 0, 0),
      C.Quaternion.fromAxisAngle(C.Cartesian3.UNIT_Z, -Math.PI / 2, new C.Quaternion()),
      new C.Cartesian3(M.SCALE, M.SCALE, M.SCALE),
      new C.Matrix4()
    );
    C.Model.fromGltfAsync({ url: 'assets/apache.glb' }).then(function (m) {
      if (!viewer || viewer.isDestroyed()) { try { m.destroy(); } catch (e) {} return; }
      try { m.shadows = C.ShadowMode.DISABLED; } catch (e) {}
      try { m.minimumPixelSize = 0; } catch (e) {}
      try { m.color = new C.Color(1.42, 1.46, 1.38, 1.0); } catch (e) {}
      try { m.imageBasedLightingFactor = new C.Cartesian2(1.0, 1.0); } catch (e) {}
      m.show = false;
      scene.primitives.add(m);
      apacheModel = m;
      if (active) updateModel(0, 0);   // 즉시 위치 적용
    }).catch(function (err) {
      console.warn('apache model load failed — procedural fallback', err);
      modelFailed = true;
      buildProceduralModel();
      if (active) { try { host.showToast('아파치 GLB 로드 실패 — 절차적 모델로 동작합니다', 2600); } catch (e) {} }
    });
  }

  /* ---------- 좌표계 계산: pos의 ENU 기저 + 기체 fwd/left/up (ECEF) ---------- */
  function computeAxes() {
    var m = C.Transforms.eastNorthUpToFixedFrame(S.pos, C.Ellipsoid.WGS84, scratch.m4a);
    AX.east.x = m[0]; AX.east.y = m[1]; AX.east.z = m[2];
    AX.north.x = m[4]; AX.north.y = m[5]; AX.north.z = m[6];
    AX.uU.x = m[8]; AX.uU.y = m[9]; AX.uU.z = m[10];
    var psi = toRad(S.heading), th = toRad(S.pitchDeg), ph = toRad(S.rollDeg);
    var ct = Math.cos(th), st = Math.sin(th), cr = Math.cos(ph), sr = Math.sin(ph);
    var f0e = Math.sin(psi), f0n = Math.cos(psi);
    var l0e = -Math.cos(psi), l0n = Math.sin(psi);
    // fwd = f0*ct + u0*st
    var fE = f0e * ct, fN = f0n * ct, fU = st;
    // up1 = u0*ct - f0*st
    var u1E = -f0e * st, u1N = -f0n * st, u1U = ct;
    // left = l0*cr + up1*sr / up = up1*cr - l0*sr  (roll + = 우측 날개 아래)
    var lE = l0e * cr + u1E * sr, lN = l0n * cr + u1N * sr, lU = u1U * sr;
    var uE = u1E * cr - l0e * sr, uN = u1N * cr - l0n * sr, uU = u1U * cr;
    var e = AX.east, n = AX.north, u = AX.uU;
    AX.fwd.x = e.x * fE + n.x * fN + u.x * fU; AX.fwd.y = e.y * fE + n.y * fN + u.y * fU; AX.fwd.z = e.z * fE + n.z * fN + u.z * fU;
    AX.left.x = e.x * lE + n.x * lN + u.x * lU; AX.left.y = e.y * lE + n.y * lN + u.y * lU; AX.left.z = e.z * lE + n.z * lN + u.z * lU;
    AX.upB.x = e.x * uE + n.x * uN + u.x * uU; AX.upB.y = e.y * uE + n.y * uN + u.y * uU; AX.upB.z = e.z * uE + n.z * uN + u.z * uU;
  }
  function localToWorld(fwd, left, up, out) {
    out.x = S.pos.x + AX.fwd.x * fwd + AX.left.x * left + AX.upB.x * up;
    out.y = S.pos.y + AX.fwd.y * fwd + AX.left.y * left + AX.upB.y * up;
    out.z = S.pos.z + AX.fwd.z * fwd + AX.left.z * left + AX.upB.z * up;
    return out;
  }
  function bodyQuat() {
    C.Matrix3.fromArray([
      AX.fwd.x, AX.fwd.y, AX.fwd.z,
      AX.left.x, AX.left.y, AX.left.z,
      AX.upB.x, AX.upB.y, AX.upB.z
    ], 0, scratch.m3);
    return C.Quaternion.fromRotationMatrix(scratch.m3, scratch.qb);
  }
  function worldVelOut(out) {
    // 기체 속도 (vF fwd + vS left + vU up) → ECEF
    out.x = AX.fwd.x * S.vF + AX.left.x * S.vS + AX.upB.x * S.vU;
    out.y = AX.fwd.y * S.vF + AX.left.y * S.vS + AX.upB.y * S.vU;
    out.z = AX.fwd.z * S.vF + AX.left.z * S.vS + AX.upB.z * S.vU;
    return out;
  }

  function updateModel(dt, now) {
    if (!S.pos) return;
    computeAxes();
    var q = bodyQuat();
    C.Quaternion.clone(q, bodyQ);
    var showModel = !S.crashed && view !== 'cockpit';
    // --- GLB 모델 ---
    if (apacheModel && fitMat) {
      C.Matrix4.fromRotationTranslation(scratch.m3, S.pos, scratch.m4a);
      C.Matrix4.multiply(scratch.m4a, fitMat, scratch.m4b);
      apacheModel.modelMatrix = scratch.m4b;
      apacheModel.show = showModel;
    }
    // --- 절차적 폴백 파트 ---
    for (var p = 0; p < procParts.length; p++) {
      var pp = procParts[p];
      localToWorld(pp.off[0], pp.off[1], pp.off[2], pp.h.pos);
      C.Quaternion.clone(q, pp.h.quat);
      pp.h.ent.show = showModel;
    }
    // --- 회전자 회전수 (가시 각속도: 호버 시에도 부드럽게, 상승·전진 시 빨라짐) ---
    var hspdN = clamp(Math.hypot(S.vF, S.vS) / P.V_FWD_MAX, 0, 1);
    var colA = Math.abs(effectiveCol());
    var spinTgt = S.crashed ? 0 : (S.onGround ? 7.0 : (15.5 + 3.5 * colA + 3.0 * hspdN));
    var tailTgt = S.crashed ? 0 : (S.onGround ? 18 : (32 + 6 * colA));
    S.rotorSpin = approach(S.rotorSpin, spinTgt, dt, 0.9);
    S.tailSpin = approach(S.tailSpin, tailTgt, dt, 0.7);
    S.spinAngle = (S.spinAngle + S.rotorSpin * dt) % (Math.PI * 2);
    S.tailAngle = (S.tailAngle + S.tailSpin * dt) % (Math.PI * 2);
    updateMainRotor(!S.crashed);
    updateTailRotor(!S.crashed);
  }

  function setBlade(h, angle, hub, R, innerR, show) {
    var ca = Math.cos(angle), sa = Math.sin(angle);
    var bd = scratch.v1, ch = scratch.v2;
    bd.x = AX.fwd.x * ca + AX.left.x * sa; bd.y = AX.fwd.y * ca + AX.left.y * sa; bd.z = AX.fwd.z * ca + AX.left.z * sa;
    C.Cartesian3.cross(AX.upB, bd, ch); C.Cartesian3.normalize(ch, ch);      // chordDir = up × bladeDir
    var d = innerR + R / 2;
    h.pos.x = hub.x + bd.x * d; h.pos.y = hub.y + bd.y * d; h.pos.z = hub.z + bd.z * d;
    C.Matrix3.fromArray([
      bd.x, bd.y, bd.z,
      ch.x, ch.y, ch.z,
      AX.upB.x, AX.upB.y, AX.upB.z
    ], 0, scratch.m3b);
    C.Quaternion.fromRotationMatrix(scratch.m3b, h.quat);
    if (h.ent.show !== show) h.ent.show = show;
  }
  function updateMainRotor(show) {
    var hub = scratch.v3;
    localToWorld(M.ROTOR.fwd, 0, M.ROTOR.up, hub);
    if (rot.hub) {
      C.Cartesian3.clone(hub, rot.hub.pos);
      C.Quaternion.clone(bodyQ, rot.hub.quat);
      if (rot.hub.ent.show !== show) rot.hub.ent.show = show;
    }
    for (var i = 0; i < 4; i++) {
      var a = S.spinAngle + i * Math.PI / 2;
      setBlade(rot.main[i], a, hub, M.ROTOR.R, M.ROTOR.inner, show);
      setBlade(rot.ghost[i], a + Math.PI / 4, hub, M.ROTOR.R, M.ROTOR.inner, show);
    }
  }
  function setTailBlade(h, angle, hub, R, innerR, show) {
    var ca = Math.cos(angle), sa = Math.sin(angle);
    var bd = scratch.v1, zz = scratch.v2;
    // 테일 로터 회전면 = 기체 fwd-up 평면, 회전축 = left
    bd.x = AX.fwd.x * ca + AX.upB.x * sa; bd.y = AX.fwd.y * ca + AX.upB.y * sa; bd.z = AX.fwd.z * ca + AX.upB.z * sa;
    C.Cartesian3.cross(bd, AX.left, zz); C.Cartesian3.normalize(zz, zz);    // Z = X × Y (Y=left)
    var d = innerR + R / 2;
    h.pos.x = hub.x + bd.x * d; h.pos.y = hub.y + bd.y * d; h.pos.z = hub.z + bd.z * d;
    C.Matrix3.fromArray([
      bd.x, bd.y, bd.z,
      AX.left.x, AX.left.y, AX.left.z,
      zz.x, zz.y, zz.z
    ], 0, scratch.m3c);
    C.Quaternion.fromRotationMatrix(scratch.m3c, h.quat);
    if (h.ent.show !== show) h.ent.show = show;
  }
  function updateTailRotor(show) {
    var hub = scratch.v3;
    localToWorld(M.TAILROTOR.fwd, M.TAILROTOR.left, M.TAILROTOR.up, hub);
    if (rot.tHub) {
      C.Cartesian3.clone(hub, rot.tHub.pos);
      // 원통 축(local Z) = 기체 left. right-handed: X=upB, Y=fwd, Z=left (upB×fwd=left)
      C.Matrix3.fromArray([
        AX.upB.x, AX.upB.y, AX.upB.z,
        AX.fwd.x, AX.fwd.y, AX.fwd.z,
        AX.left.x, AX.left.y, AX.left.z
      ], 0, scratch.m3b);
      C.Quaternion.fromRotationMatrix(scratch.m3b, rot.tHub.quat);
      if (rot.tHub.ent.show !== show) rot.tHub.ent.show = show;
    }
    for (var i = 0; i < 4; i++) {
      setTailBlade(rot.tail[i], S.tailAngle + i * Math.PI / 2, hub, M.TAILROTOR.R, M.TAILROTOR.inner, show);
    }
  }

  function hideApacheEntities() {
    try { if (apacheModel) apacheModel.show = false; } catch (e) {}
    for (var i = 0; i < holders.length; i++) { try { holders[i].ent.show = false; } catch (e) {} }
    hideAllProjectiles();
  }

  /* ==========================================================================
   *  7. 무장 — M230 30mm 체인건 · 하이드라 70 · AGM-114 헬파이어
   * ========================================================================== */
  var W = {
    gun: { ammo: WPN.gun.max, cd: 0, reloadT: 0, emptyAt: 0 },
    rocket: { ammo: WPN.rocket.max, cd: 0, reloadT: 0, emptyAt: 0, salvoLeft: 0, salvoT: 0, side: 1 },
    hellfire: { ammo: WPN.hellfire.max, cd: 0, reloadT: 0, emptyAt: 0, side: 1 },
    held: { gun: false, rocket: false, hellfire: false },
    shots: { gun: 0, rocket: 0, hellfire: 0 },
    impacts: { gun: 0, rocket: 0, hellfire: 0 },
    now: 0
  };
  var AIM = { valid: false, lat: 0, lng: 0, h: 0, dist: 0, pos: null, nextAt: 0 };
  var FX_DUMMY = null;
  var texFire = null, texSmoke = null, texDot = null;
  var tracers = [], rockets = [], hellfires = [];
  var poolsBuilt = false;

  function makeRadialTexture(stops, size) {
    try {
      var cv = document.createElement('canvas'); cv.width = size || 96; cv.height = size || 96;
      var g = cv.getContext('2d'); var r = (size || 96) / 2;
      var gr = g.createRadialGradient(r, r, 0, r, r, r);
      for (var i = 0; i < stops.length; i++) gr.addColorStop(stops[i][0], stops[i][1]);
      g.fillStyle = gr; g.fillRect(0, 0, cv.width, cv.height);
      return cv.toDataURL('image/png');
    } catch (e) { return null; }
  }
  function makeCloudTexture(size, blobs, peak) {
    try {
      var cv = document.createElement('canvas'); cv.width = size; cv.height = size;
      var g = cv.getContext('2d'); var pk = peak || 0.82;
      for (var i = 0; i < blobs; i++) {
        var big = i === 0;
        var ang = Math.random() * Math.PI * 2;
        var dd = big ? 0 : Math.random() * size * 0.19;
        var x = size / 2 + Math.cos(ang) * dd, y = size / 2 + Math.sin(ang) * dd;
        var rad = size * (big ? 0.31 : 0.13 + Math.random() * 0.14);
        var gr = g.createRadialGradient(x, y, 0, x, y, rad);
        gr.addColorStop(0, 'rgba(255,255,255,' + pk + ')');
        gr.addColorStop(0.55, 'rgba(255,255,255,' + (pk * 0.52).toFixed(3) + ')');
        gr.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = gr; g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
      }
      return cv.toDataURL('image/png');
    } catch (e) { return null; }
  }
  function makeTrailEnt(arr, width, rgb, glow) {
    var mat = glow ? new C.PolylineGlowMaterialProperty({ glowPower: 0.34, taperPower: 0.55, color: new C.Color(rgb[0], rgb[1], rgb[2], 0) })
                   : new C.Color(rgb[0], rgb[1], rgb[2], 0);
    var e = viewer.entities.add({
      show: false,
      polyline: {
        positions: new C.CallbackProperty(function () { return arr.length >= 2 ? arr : FX_DUMMY; }, false),
        width: width, arcType: C.ArcType.NONE, material: mat
      }
    });
    e._apA = -1; e._apRgb = rgb;
    return e;
  }
  function paintTrail(ent, arr, alpha) {
    if (!ent) return;
    var show = alpha > 0.015 && arr.length >= 2;
    if (ent.show !== show) ent.show = show;
    if (show && Math.abs((ent._apA == null ? -1 : ent._apA) - alpha) > 0.01) {
      ent._apA = alpha;
      try { ent.polyline.material.color = new C.Color(ent._apRgb[0], ent._apRgb[1], ent._apRgb[2], alpha); } catch (e) {}
    }
  }
  function pushTrailPoint(arr, p, maxN) {
    arr.push(new C.Cartesian3(p.x, p.y, p.z));
    while (arr.length > maxN) arr.shift();
  }

  function mkTracerSlot() {
    var seg = [new C.Cartesian3(), new C.Cartesian3()];
    var ent = viewer.entities.add({
      show: false,
      polyline: {
        positions: new C.CallbackProperty(function () { return seg; }, false),
        width: 2.8, arcType: C.ArcType.NONE,
        material: new C.PolylineGlowMaterialProperty({ glowPower: 0.55, taperPower: 0.9, color: new C.Color(1.0, 0.78, 0.24, 0.96) })
      }
    });
    return { active: false, pos: new C.Cartesian3(), vel: new C.Cartesian3(), age: 0, life: WPN.gun.life, dist: 0, seg: seg, ent: ent };
  }
  function mkRocketSlot() {
    var arr = [];
    var halo = makeTrailEnt(arr, 9.0, [0.88, 0.88, 0.90], true);
    var core = makeTrailEnt(arr, 2.6, [1.0, 0.86, 0.58], false);
    // 발사체 머리(billboard)는 buildPools에서 texFire 준비 후 붙인다
    return { active: false, pos: new C.Cartesian3(), vel: new C.Cartesian3(), speed: 0, target: new C.Cartesian3(), lat: 0, lng: 0, h: 0,
             age: 0, life: WPN.rocket.life, dist: 0, trail: arr, halo: halo, core: core, body: null, bodyPos: null,
             trailAcc: 0, trailFade: -1 };
  }
  function mkHellfireSlot() {
    var arr = [];
    var halo = makeTrailEnt(arr, 16.0, [0.72, 0.72, 0.76], true);
    var core = makeTrailEnt(arr, 5.4, [1.0, 0.80, 0.48], false);
    return { active: false, pos: new C.Cartesian3(), vel: new C.Cartesian3(), speed: 0, maxSpeed: WPN.hellfire.speedMax, accel: WPN.hellfire.accel,
             target: new C.Cartesian3(), lat: 0, lng: 0, h: 0, age: 0, life: WPN.hellfire.life, dist: 0, targetDist: 0,
             trail: arr, halo: halo, core: core, body: null, trailAcc: 0, trailFade: -1 };
  }

  function buildPools() {
    if (poolsBuilt) return;
    poolsBuilt = true;
    try {
      FX_DUMMY = [C.Cartesian3.fromDegrees(0, 0, 0), C.Cartesian3.fromDegrees(0, 0, 1)];
      texFire = makeRadialTexture([[0, 'rgba(255,252,235,1)'], [0.22, 'rgba(255,225,130,0.98)'], [0.5, 'rgba(255,128,32,0.85)'], [0.8, 'rgba(120,24,4,0.32)'], [1, 'rgba(40,8,0,0)']], 96);
      texSmoke = makeCloudTexture(96, 14, 0.82);
      for (var i = 0; i < 20; i++) tracers.push(mkTracerSlot());
      for (var j = 0; j < 6; j++) {
        var rs = mkRocketSlot();
        var hpos = new C.Cartesian3();
        (function (slot, hp) {
          slot.body = viewer.entities.add({
            show: false,
            position: new C.CallbackProperty(function () { return hp; }, false),
            billboard: { image: texFire, sizeInMeters: true, width: 3.0, height: 3.0, color: new C.Color(1, 0.92, 0.72, 0.96) }
          });
        })(rs, hpos);
        rs.bodyPos = hpos;
        rockets.push(rs);
      }
      for (var k = 0; k < 4; k++) {
        var hs = mkHellfireSlot();
        var hpos2 = new C.Cartesian3();
        (function (slot, hp) {
          slot.body = viewer.entities.add({
            show: false,
            position: new C.CallbackProperty(function () { return hp; }, false),
            billboard: { image: texFire, sizeInMeters: true, width: 5.0, height: 5.0, color: new C.Color(1, 0.80, 0.5, 0.96) }
          });
        })(hs, hpos2);
        hs.bodyPos = hpos2;
        hellfires.push(hs);
      }
    } catch (e) { console.warn('apache pools', e); }
  }

  function hideAllProjectiles() {
    var i;
    for (i = 0; i < tracers.length; i++) { tracers[i].active = false; if (tracers[i].ent) tracers[i].ent.show = false; }
    for (i = 0; i < rockets.length; i++) {
      var r = rockets[i]; r.active = false; r.trailFade = -1; r.trail.length = 0;
      paintTrail(r.halo, r.trail, 0); paintTrail(r.core, r.trail, 0);
      if (r.body) r.body.show = false;
    }
    for (i = 0; i < hellfires.length; i++) {
      var h = hellfires[i]; h.active = false; h.trailFade = -1; h.trail.length = 0;
      paintTrail(h.halo, h.trail, 0); paintTrail(h.core, h.trail, 0);
      if (h.body) h.body.show = false;
    }
  }
  function resetWeapons() {
    W.gun.ammo = WPN.gun.max; W.rocket.ammo = WPN.rocket.max; W.hellfire.ammo = WPN.hellfire.max;
    W.gun.cd = 0; W.rocket.cd = 0; W.hellfire.cd = 0;
    W.gun.reloadT = 0; W.rocket.reloadT = 0; W.hellfire.reloadT = 0;
    W.gun.emptyAt = 0; W.rocket.emptyAt = 0; W.hellfire.emptyAt = 0;
    W.rocket.salvoLeft = 0; W.rocket.salvoT = 0; W.rocket.side = 1; W.hellfire.side = 1;
    W.held.gun = false; W.held.rocket = false; W.held.hellfire = false;
    hideAllProjectiles();
  }
  function startReload(key) {
    var spec = WPN[key], st = W[key];
    if (st.reloadT > 0) return false;
    if (st.ammo >= spec.max) return false;
    st.reloadT = spec.reload;
    return true;
  }
  function reloadAll() {
    if (!S.spawned) return false;
    var any = false;
    ['gun', 'rocket', 'hellfire'].forEach(function (k) { if (startReload(k)) any = true; });
    if (any) { W.rocket.salvoLeft = 0; playReloadSfx(); host.showToast('↻ 아파치 무장 재장전 중…', 1100); }
    else host.showToast('무장은 이미 가득 찼어요', 900);
    return any;
  }

  function computeAimPoint(force) {
    if (!AIM.pos) AIM.pos = new C.Cartesian3();
    var t = performance.now();
    if (!force && t < AIM.nextAt) return;
    AIM.nextAt = t + 80;
    if (!camera || !C) return;
    var dir = camera.directionWC;
    var e = AX.east, n = AX.north, u = AX.uU;
    var de = dir.x * e.x + dir.y * e.y + dir.z * e.z;
    var dn = dir.x * n.x + dir.y * n.y + dir.z * n.z;
    var du = dir.x * u.x + dir.y * u.y + dir.z * u.z;
    var lat = S.lat, lng = S.lng, h = S.altMSL;
    var R = 6371008.8;
    var hit = null;
    if (du < -0.004) {
      var step = 35, maxD = 6500;
      for (var d = step; d <= maxD; d += step) {
        var hh = h + du * d;
        var la = lat + toDeg(dn * d / R);
        var ln = lng + toDeg(de * d / (R * Math.max(0.05, Math.cos(toRad(la)))));
        var gh = host.groundHeightAt(la, ln);
        if (hh <= gh + 1.0) { hit = { lat: la, lng: ln, h: gh, dist: d }; break; }
      }
    }
    if (!hit) {
      var bp = destPoint(lat, lng, S.heading, 1400);
      hit = { lat: bp.lat, lng: bp.lng, h: host.groundHeightAt(bp.lat, bp.lng), dist: 1400 };
    }
    AIM.lat = hit.lat; AIM.lng = hit.lng; AIM.h = hit.h; AIM.dist = hit.dist; AIM.valid = true;
    C.Cartesian3.fromDegrees(hit.lng, hit.lat, hit.h + 0.5, C.Ellipsoid.WGS84, AIM.pos);
  }

  /* ---------- 발사: M230 30mm 체인건 (예광탄) ---------- */
  function fireGunRound() {
    if (!poolsBuilt || S.crashed || !S.spawned) return false;
    if (W.gun.cd > 0) return false;
    if (W.gun.ammo <= 0) { if (!W.gun.emptyAt) W.gun.emptyAt = W.now; return false; }
    var tr = null, oldest = -1;
    for (var i = 0; i < tracers.length; i++) { if (!tracers[i].active) { tr = tracers[i]; break; } if (tracers[i].age > oldest) { oldest = tracers[i].age; tr = tracers[i]; } }
    if (!tr) return false;
    setupSingleTracer(tr);
    W.gun.ammo--; W.gun.cd += WPN.gun.rate; W.shots.gun++;
    if (W.gun.ammo === 0) W.gun.emptyAt = W.now;
    playGun30();
    host.addShake(0.05);
    return true;
  }
  function setupSingleTracer(tr) {
    var muzzle = localToWorld(M.GUN_MUZZLE.fwd, M.GUN_MUZZLE.left, M.GUN_MUZZLE.up, scratch.v1);
    // 조준점(화면 중앙 레이의 지면 교점)으로 수렴
    var dx = AIM.pos.x - muzzle.x, dy = AIM.pos.y - muzzle.y, dz = AIM.pos.z - muzzle.z;
    var dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;
    // 미세 분산 (±0.35°) — 기체 좌표계 left/up 기준
    var sx = (Math.random() - 0.5) * 0.012, sy = (Math.random() - 0.5) * 0.012;
    dx += AX.left.x * sx + AX.upB.x * sy; dy += AX.left.y * sx + AX.upB.y * sy; dz += AX.left.z * sx + AX.upB.z * sy;
    var l2 = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1; dx /= l2; dy /= l2; dz /= l2;
    // 기체 속도 + 총구 속도
    worldVelOut(scratch.v2);
    tr.vel.x = scratch.v2.x + dx * WPN.gun.speed;
    tr.vel.y = scratch.v2.y + dy * WPN.gun.speed;
    tr.vel.z = scratch.v2.z + dz * WPN.gun.speed;
    C.Cartesian3.clone(muzzle, tr.pos);
    tr.active = true; tr.age = 0; tr.dist = 0; tr.life = WPN.gun.life;
    C.Cartesian3.clone(tr.pos, tr.seg[0]); C.Cartesian3.clone(tr.pos, tr.seg[1]);
    if (!tr.ent.show) tr.ent.show = true;
  }

  /* ---------- 발사: 하이드라 70 로켓 (연발 살보) ---------- */
  function startRocketSalvo() {
    if (S.crashed || W.rocket.ammo <= 0) { if (!W.rocket.emptyAt) W.rocket.emptyAt = W.now; return false; }
    if (W.rocket.cd > 0 || W.rocket.salvoLeft > 0) return false;
    W.rocket.salvoLeft = WPN.rocket.salvo;
    W.rocket.salvoT = 0;
    W.rocket.cd = WPN.rocket.gap;
    return true;
  }
  function fireRocket() {
    if (S.crashed || W.rocket.ammo <= 0) return false;
    var s = null, oldest = -1;
    for (var i = 0; i < rockets.length; i++) { if (!rockets[i].active) { s = rockets[i]; break; } if (rockets[i].age > oldest) { oldest = rockets[i].age; s = rockets[i]; } }
    if (!s) return false;
    var side = W.rocket.side; W.rocket.side = -W.rocket.side;
    var p = s.pos;
    localToWorld(M.PYLON.fwd + (Math.random() - 0.5) * 0.4, side * M.PYLON.left, M.PYLON.up + (Math.random() - 0.5) * 0.2, p);
    var tx = AIM.pos.x - p.x, ty = AIM.pos.y - p.y, tz = AIM.pos.z - p.z;
    var tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;
    // 살짝 로프트(위로 뜨는 방향)
    tx += AX.upB.x * 0.025; ty += AX.upB.y * 0.025; tz += AX.upB.z * 0.025;
    var l2 = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1; tx /= l2; ty /= l2; tz /= l2;
    worldVelOut(scratch.v2);
    s.vel.x = scratch.v2.x * 0.7 + tx * WPN.rocket.speed0;
    s.vel.y = scratch.v2.y * 0.7 + ty * WPN.rocket.speed0;
    s.vel.z = scratch.v2.z * 0.7 + tz * WPN.rocket.speed0;
    s.speed = WPN.rocket.speed0;
    C.Cartesian3.clone(AIM.pos, s.target);
    s.lat = AIM.lat; s.lng = AIM.lng; s.h = AIM.h;
    s.active = true; s.age = 0; s.dist = 0; s.life = WPN.rocket.life; s.trail.length = 0; s.trailAcc = 0; s.trailFade = -1;
    s.halo._apA = -1; s.core._apA = -1;
    C.Cartesian3.clone(s.pos, s.bodyPos);
    s.body.show = true;
    W.rocket.ammo--; W.shots.rocket++;
    if (W.rocket.ammo === 0) W.rocket.emptyAt = W.now;
    playRocketWhoosh(); host.addShake(0.14);
    return true;
  }

  /* ---------- 발사: AGM-114 헬파이어 (조준점 유도 → 전술핵급) ---------- */
  function fireHellfire() {
    if (S.crashed || W.hellfire.cd > 0) return false;
    if (W.hellfire.ammo <= 0) { if (!W.hellfire.emptyAt) W.hellfire.emptyAt = W.now; return false; }
    var s = null, oldest = -1;
    for (var i = 0; i < hellfires.length; i++) { if (!hellfires[i].active) { s = hellfires[i]; break; } if (hellfires[i].age > oldest) { oldest = hellfires[i].age; s = hellfires[i]; } }
    if (!s) return false;
    var side = W.hellfire.side; W.hellfire.side = -W.hellfire.side;
    var p = s.pos;
    localToWorld(M.PYLON.fwd + 0.2, side * M.PYLON.left, M.PYLON.up + 0.1, p);
    var tx = AIM.pos.x - p.x, ty = AIM.pos.y - p.y, tz = AIM.pos.z - p.z;
    var tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;
    worldVelOut(scratch.v2);
    s.vel.x = scratch.v2.x * 0.82 + tx * 42 - AX.upB.x * 8;
    s.vel.y = scratch.v2.y * 0.82 + ty * 42 - AX.upB.y * 8;
    s.vel.z = scratch.v2.z * 0.82 + tz * 42 - AX.upB.z * 8;
    var sp0 = Math.sqrt(s.vel.x * s.vel.x + s.vel.y * s.vel.y + s.vel.z * s.vel.z) || 1;
    s.speed = Math.max(WPN.hellfire.speed0, Math.min(360, sp0));
    s.maxSpeed = WPN.hellfire.speedMax; s.accel = WPN.hellfire.accel;
    C.Cartesian3.clone(AIM.pos, s.target);
    s.lat = AIM.lat; s.lng = AIM.lng; s.h = AIM.h;
    s.active = true; s.age = 0; s.dist = 0; s.life = WPN.hellfire.life; s.targetDist = 0;
    s.trail.length = 0; s.trailAcc = 0; s.trailFade = -1;
    s.halo._apA = -1; s.core._apA = -1;
    C.Cartesian3.clone(s.pos, s.bodyPos);
    s.body.show = true;
    W.hellfire.ammo--; W.hellfire.cd = WPN.hellfire.gap; W.shots.hellfire++;
    if (W.hellfire.ammo === 0) W.hellfire.emptyAt = W.now;
    playHellfireLaunch(); host.addShake(0.18);
    return true;
  }

  function detonateRocket(s, hitGround) {
    if (!s.active) return;
    s.active = false;
    var c = C.Cartographic.fromCartesian(s.pos);
    var lat = C.Math.toDegrees(c.latitude), lng = C.Math.toDegrees(c.longitude);
    var water = !hitGround || (host.isLand(lat, lng) === false);
    if (hitGround) {
      // 지면에 닿게 고정 (spawnBlast가 지형 기준 크레이터를 찍음)
      var gh = host.groundHeightAt(lat, lng);
      var cp = C.Cartographic.clone(c); cp.height = gh + 0.5;
      C.Cartographic.toCartesian(cp, C.Ellipsoid.WGS84, s.pos);
      host.world.blast(s.pos, 'hydra', true, water);
    } else {
      host.world.blast(s.pos, 'hydra', false, false);
    }
    var dist = C.Cartesian3.distance(s.pos, S.pos);
    host.world.flash(dist, false, false);
    host.world.explosionAudio(1.15, dist);
    host.addShake(1.5 * clamp(1 - dist / 1500, 0, 1));
    W.impacts.rocket++;
    s.trailFade = 0.30;
    if (s.body && s.body.show) s.body.show = false;
  }
  function detonateHellfire(s, hitGround) {
    if (!s.active) return;
    s.active = false;
    var c = C.Cartographic.fromCartesian(s.pos);
    var lat = C.Math.toDegrees(c.latitude), lng = C.Math.toDegrees(c.longitude);
    var water = !hitGround || (host.isLand(lat, lng) === false);
    if (hitGround) {
      var gh = host.groundHeightAt(lat, lng);
      var cp = C.Cartographic.clone(c); cp.height = gh + 0.5;
      C.Cartographic.toCartesian(cp, C.Ellipsoid.WGS84, s.pos);
      host.world.blast(s.pos, 'agm', true, water);     // 전술핵급 + 영구 크레이터 + OSM 건물 파괴(구역 반경 craterR×1.15)
    } else {
      host.world.blast(s.pos, 'agm', false, false);
    }
    var dist = C.Cartesian3.distance(s.pos, S.pos);
    host.world.flash(dist, true, true);
    host.world.nukeAudio(dist);
    host.addShake(4.5 * Math.pow(clamp(1 - dist / 6500, 0, 1), 1.2));
    W.impacts.hellfire++;
    s.trailFade = 0.36;
    if (s.body && s.body.show) s.body.show = false;
  }

  function updateTracers(dt) {
    for (var i = 0; i < tracers.length; i++) {
      var tr = tracers[i];
      if (!tr.active) { if (tr.ent.show) tr.ent.show = false; continue; }
      var steps = Math.max(1, Math.ceil(dt / 0.02)), hs = dt / steps;
      for (var k = 0; k < steps && tr.active; k++) {
        tr.pos.x += tr.vel.x * hs; tr.pos.y += tr.vel.y * hs; tr.pos.z += tr.vel.z * hs;
        var sp = Math.sqrt(tr.vel.x * tr.vel.x + tr.vel.y * tr.vel.y + tr.vel.z * tr.vel.z) || 1;
        tr.dist += sp * hs; tr.age += hs;
        var c = C.Cartographic.fromCartesian(tr.pos);
        var lat = C.Math.toDegrees(c.latitude), lng = C.Math.toDegrees(c.longitude);
        var gh = host.groundHeightAt(lat, lng);
        if (c.height <= gh + 0.4) {
          var cp = C.Cartographic.clone(c); cp.height = gh + 0.4;
          C.Cartographic.toCartesian(cp, C.Ellipsoid.WGS84, tr.pos);
          host.world.puff(tr.pos, host.isLand(lat, lng) === false);
          W.impacts.gun++;
          tr.active = false; tr.ent.show = false;
          break;
        }
        if (tr.age >= tr.life || tr.dist >= WPN.gun.range) { tr.active = false; tr.ent.show = false; break; }
        var tl = Math.min(22, Math.max(6, sp * 0.022));
        tr.seg[0].x = tr.pos.x - tr.vel.x / sp * tl; tr.seg[0].y = tr.pos.y - tr.vel.y / sp * tl; tr.seg[0].z = tr.pos.z - tr.vel.z / sp * tl;
        tr.seg[1].x = tr.pos.x; tr.seg[1].y = tr.pos.y; tr.seg[1].z = tr.pos.z;
      }
    }
  }

  function updateRockets(dt) {
    for (var i = 0; i < rockets.length; i++) {
      var s = rockets[i];
      if (!s.active) {
        if (s.trailFade >= 0) {
          s.trailFade -= dt;
          if (s.trailFade <= 0) { s.trailFade = -1; s.trail.length = 0; paintTrail(s.halo, s.trail, 0); paintTrail(s.core, s.trail, 0); }
          else { var af = s.trailFade / 0.30; paintTrail(s.halo, s.trail, 0.55 * af); paintTrail(s.core, s.trail, 0.8 * af); }
        }
        continue;
      }
      var steps = Math.max(1, Math.ceil(dt / 0.02)), hs = dt / steps;
      for (var k = 0; k < steps && s.active; k++) {
        var tx = s.target.x - s.pos.x, ty = s.target.y - s.pos.y, tz = s.target.z - s.pos.z;
        var dT = Math.sqrt(tx * tx + ty * ty + tz * tz);
        if (dT < 24) { detonateRocket(s, true); break; }
        tx /= dT; ty /= dT; tz /= dT;
        s.speed = Math.min(WPN.rocket.speedMax, s.speed + WPN.rocket.accel * hs);
        var vm = Math.sqrt(s.vel.x * s.vel.x + s.vel.y * s.vel.y + s.vel.z * s.vel.z) || 1;
        var kk = 1 - Math.exp(-hs / 0.42);
        var nx = s.vel.x / vm, ny = s.vel.y / vm, nz = s.vel.z / vm;
        var bx = nx + (tx - nx) * kk, by = ny + (ty - ny) * kk, bz = nz + (tz - nz) * kk;
        var bl = Math.sqrt(bx * bx + by * by + bz * bz) || 1;
        s.vel.x = bx / bl * s.speed; s.vel.y = by / bl * s.speed; s.vel.z = bz / bl * s.speed;
        // 약한 중력
        s.vel.x -= AX.uU.x * 9.81 * 0.28 * hs; s.vel.y -= AX.uU.y * 9.81 * 0.28 * hs; s.vel.z -= AX.uU.z * 9.81 * 0.28 * hs;
        s.pos.x += s.vel.x * hs; s.pos.y += s.vel.y * hs; s.pos.z += s.vel.z * hs;
        s.dist += s.speed * hs; s.age += hs;
        var c2 = C.Cartographic.fromCartesian(s.pos);
        var lat2 = C.Math.toDegrees(c2.latitude), lng2 = C.Math.toDegrees(c2.longitude);
        var gh = host.groundHeightAt(lat2, lng2);
        if (c2.height <= gh + 1.0) { detonateRocket(s, true); break; }
        if (s.age >= s.life || s.dist >= WPN.rocket.range) { detonateRocket(s, false); break; }
        s.trailAcc += hs;
        if (s.trailAcc >= 0.02) { s.trailAcc = 0; pushTrailPoint(s.trail, s.pos, 24); }
      }
      if (s.active) {
        C.Cartesian3.clone(s.pos, s.bodyPos);
        paintTrail(s.halo, s.trail, 0.55); paintTrail(s.core, s.trail, 0.82);
      }
    }
  }

  function updateHellfires(dt) {
    for (var i = 0; i < hellfires.length; i++) {
      var s = hellfires[i];
      if (!s.active) {
        if (s.trailFade >= 0) {
          s.trailFade -= dt;
          if (s.trailFade <= 0) { s.trailFade = -1; s.trail.length = 0; paintTrail(s.halo, s.trail, 0); paintTrail(s.core, s.trail, 0); }
          else { var af = s.trailFade / 0.36; paintTrail(s.halo, s.trail, 0.42 * af); paintTrail(s.core, s.trail, 0.66 * af); }
        }
        continue;
      }
      var steps = Math.max(1, Math.ceil(dt / 0.02)), hs = dt / steps;
      for (var k = 0; k < steps && s.active; k++) {
        var tx = s.target.x - s.pos.x, ty = s.target.y - s.pos.y, tz = s.target.z - s.pos.z;
        var dT = Math.sqrt(tx * tx + ty * ty + tz * tz);
        s.targetDist = dT;
        if (dT < 16) { detonateHellfire(s, true); break; }
        tx /= dT; ty /= dT; tz /= dT;
        s.speed = Math.min(s.maxSpeed, s.speed + s.accel * hs);
        var vm = Math.sqrt(s.vel.x * s.vel.x + s.vel.y * s.vel.y + s.vel.z * s.vel.z) || 1;
        var kk = 1 - Math.exp(-hs / 0.28);
        var nx = s.vel.x / vm, ny = s.vel.y / vm, nz = s.vel.z / vm;
        var bx = nx + (tx - nx) * kk, by = ny + (ty - ny) * kk, bz = nz + (tz - nz) * kk;
        var bl = Math.sqrt(bx * bx + by * by + bz * bz) || 1;
        s.vel.x = bx / bl * s.speed; s.vel.y = by / bl * s.speed; s.vel.z = bz / bl * s.speed;
        s.vel.x -= AX.uU.x * 9.81 * 0.5 * hs; s.vel.y -= AX.uU.y * 9.81 * 0.5 * hs; s.vel.z -= AX.uU.z * 9.81 * 0.5 * hs;
        var vm2 = Math.sqrt(s.vel.x * s.vel.x + s.vel.y * s.vel.y + s.vel.z * s.vel.z) || 1;
        s.vel.x *= s.speed / vm2; s.vel.y *= s.speed / vm2; s.vel.z *= s.speed / vm2;
        s.pos.x += s.vel.x * hs; s.pos.y += s.vel.y * hs; s.pos.z += s.vel.z * hs;
        s.dist += s.speed * hs; s.age += hs;
        var c2 = C.Cartographic.fromCartesian(s.pos);
        var lat2 = C.Math.toDegrees(c2.latitude), lng2 = C.Math.toDegrees(c2.longitude);
        var gh = host.groundHeightAt(lat2, lng2);
        if (c2.height <= gh + 1.0) { detonateHellfire(s, true); break; }
        if (s.age >= s.life || s.dist >= WPN.hellfire.range) { detonateHellfire(s, false); break; }
        s.trailAcc += hs;
        if (s.trailAcc >= 0.028) { s.trailAcc = 0; pushTrailPoint(s.trail, s.pos, 18); }
      }
      if (s.active) {
        C.Cartesian3.clone(s.pos, s.bodyPos);
        paintTrail(s.halo, s.trail, 0.42); paintTrail(s.core, s.trail, 0.66);
      }
    }
  }

  function updateWeapons(dt) {
    if (dt > 0.1) dt = 0.1;
    W.now += dt;
    var i;
    // 쿨다운 · 재장전 · 자동 재장전
    var specs = { gun: WPN.gun, rocket: WPN.rocket, hellfire: WPN.hellfire };
    for (var key in specs) {
      W[key].cd -= dt; if (W[key].cd < -0.15) W[key].cd = -0.15;
      if (W[key].reloadT > 0) {
        W[key].reloadT -= dt;
        if (W[key].reloadT <= 0) { W[key].reloadT = 0; W[key].ammo = specs[key].max; W[key].emptyAt = 0; playReloadSfx(); }
      } else if (W[key].ammo === 0 && W[key].emptyAt > 0 && W.now - W[key].emptyAt > specs[key].autoAfter) {
        startReload(key);
      }
    }
    // 발사 입력 (버튼 홀드 + PC 키)
    if (!S.crashed && S.spawned) {
      var gunHeld = W.held.gun || !!keys['g'];
      var rockHeld = W.held.rocket || !!keys['f'];
      var hellHeld = W.held.hellfire || !!keys['b'];
      if (gunHeld) { for (var g = 0; g < 3 && W.gun.cd <= 0; g++) { if (!fireGunRound()) break; } }
      if (W.rocket.salvoLeft > 0) {
        W.rocket.salvoT -= dt;
        if (W.rocket.salvoT <= 0) {
          if (W.rocket.ammo > 0) { fireRocket(); W.rocket.salvoLeft--; W.rocket.salvoT = WPN.rocket.salvoGap; }
          else W.rocket.salvoLeft = 0;
        }
      }
      if (rockHeld && W.rocket.cd <= 0 && W.rocket.salvoLeft === 0) startRocketSalvo();
      if (hellHeld && W.hellfire.cd <= 0) fireHellfire();
    }
    updateTracers(dt);
    updateRockets(dt);
    updateHellfires(dt);
    computeAimPoint(false);
  }

  /* ==========================================================================
   *  8. 이지 / 자동호버 물리
   * ========================================================================== */
  function effectiveCol() {
    if (Math.abs(kcol) > 0.005) return kcol;
    return input.col;
  }
  function readInputs(dt) {
    var sx = input.stickX, sy = input.stickY;
    if (keys['w'] || keys['arrowup']) sy += 1;
    if (keys['s'] || keys['arrowdown']) sy -= 1;
    if (keys['d'] || keys['arrowright']) sx += 1;
    if (keys['a'] || keys['arrowleft']) sx -= 1;
    sx = clamp(sx, -1, 1); sy = clamp(sy, -1, 1);
    var m = Math.hypot(sx, sy);
    if (m > 1) { sx /= m; sy /= m; }
    // 키보드 콜렉티브: E/Space 상승(+) · Q/Shift 하강(−) — 떼면 중앙 호버로 복귀
    var kc = (keys['e'] || keys[' ']) ? 1 : ((keys['q'] || keys['shift']) ? -1 : 0);
    if (kc !== 0) kcol = approach(kcol, kc, dt, 0.32);
    else { kcol *= Math.exp(-dt / 0.24); if (Math.abs(kcol) < 0.02) kcol = 0; }
    return { sx: sx, sy: sy, col: effectiveCol() };
  }

  function physStep(h) {
    if (!S.spawned || S.crashed) return;
    var inp = readInputs(h);
    var sx = inp.sx, sy = inp.sy, col = inp.col;
    var now = performance.now();

    // --- 수평 속도 (전진/후진 + 자동 호버 제동) ---
    var hspd = Math.hypot(S.vF, S.vS);
    var tgtF, tauF;
    if (Math.abs(sy) > P.DETENT) {
      tgtF = sy > 0 ? sy * P.V_FWD_MAX : sy * P.V_BACK_MAX;
      tauF = sy > 0 ? (P.TAU_ACC * (hspd < 3 ? 0.72 : 1.0)) : P.TAU_BACK;
    } else { tgtF = 0; tauF = P.TAU_REL; }
    S.vF = approach(S.vF, tgtF, h, tauF);
    if (tgtF === 0 && Math.abs(S.vF) < 0.02) S.vF = 0;

    var tgtS = (Math.abs(sx) > P.DETENT) ? -sx * P.V_SIDE_MAX : 0;
    S.vS = approach(S.vS, tgtS, h, Math.abs(sx) > P.DETENT ? P.TAU_ACC : P.TAU_REL);
    if (tgtS === 0 && Math.abs(S.vS) < 0.02) S.vS = 0;

    // --- 선회(yaw) ---
    var yawTgt = (Math.abs(sx) > P.DETENT) ? sx * P.YAW_RATE : 0;
    S.yawRate = approach(S.yawRate, yawTgt, h, P.YAW_TAU);
    if (S.onGround) S.yawRate = 0;
    S.heading = wrap360(S.heading + S.yawRate * h);

    // --- 수직 속도 (콜렉티브: 중앙 디텐트 = 호버 유지) ---
    var vUpTgt;
    if (col > P.COL_DETENT) vUpTgt = col * P.V_UP_MAX;
    else if (col < -P.COL_DETENT) vUpTgt = col * P.V_DOWN_MAX;
    else vUpTgt = 0;
    if (S.altMSL > P.MAX_ALT && vUpTgt > 0) vUpTgt = 0;
    S.vU = approach(S.vU, vUpTgt, h, P.TAU_VUP);
    if (vUpTgt === 0 && Math.abs(S.vU) < 0.02) S.vU = 0;

    // --- 자세 (시각) ---
    var pitchTgt;
    if (Math.abs(sy) > P.DETENT) pitchTgt = -P.PITCH_MAX * sy;             // 전진 = 기수 아래 / 후진 = 기수 위
    else pitchTgt = clamp(S.vF * 0.15, 0, 9);                              // 스틱 놓음 → 전진 관성 제동 시 살짝 플레어
    if (S.onGround) pitchTgt = 0;
    S.pitchDeg = approach(S.pitchDeg, pitchTgt, h, P.ATT_TAU);
    var rollTgt = (Math.abs(sx) > P.DETENT) ? sx * P.ROLL_MAX : 0;          // 우측 스틱 = 오른쪽 뱅크
    if (S.onGround) rollTgt = 0;
    S.rollDeg = approach(S.rollDeg, rollTgt, h, P.ATT_TAU);

    // --- 위치 적분 ---
    if (S.onGround) {
      // 지면 또는 옥상(S.roofMsl) 착지 상태
      S.groundH = Math.max(host.groundHeightAt(S.lat, S.lng), S.roofMsl || 0);
      S.altMSL = S.groundH + M.GEAR_CLEAR;
      S.agl = 0;
      S.vF = 0; S.vS = 0; S.vU = 0;
      if (vUpTgt > 0.35) {
        S.onGround = false; S.vU = 0.25;                              // 콜렉티브 상승 → 이륙
        if (S.roofMsl) { S.roofMsl = 0; S.roofGraceUntil = now + 1800; }   // 옥상 이륙 직후 건물 충돌 유예
      }
    } else {
      var hs = Math.sin(toRad(S.heading)), hc = Math.cos(toRad(S.heading));
      var dE = (S.vF * hs - S.vS * hc) * h;
      var dN = (S.vF * hc + S.vS * hs) * h;
      var R = 6371008.8;
      var cosLat = Math.max(0.05, Math.cos(toRad(S.lat)));
      S.lat += toDeg(dN / R);
      S.lng += toDeg(dE / (R * cosLat));
      S.altMSL += S.vU * h;
      S.groundH = host.groundHeightAt(S.lat, S.lng);
      S.agl = S.altMSL - S.groundH - M.GEAR_CLEAR;
      var floor = S.groundH + M.GEAR_CLEAR;
      if (S.altMSL <= floor + 0.02) {
        var water = host.isLand(S.lat, S.lng) === false;
        var hspdKmh = Math.hypot(S.vF, S.vS) * 3.6;
        if (!water && Math.abs(S.vU) <= P.LAND_VUP && hspdKmh <= P.LAND_SPEED && Math.abs(S.rollDeg) <= P.LAND_TILT && Math.abs(S.pitchDeg) <= P.LAND_TILT + 3) {
          // 부드러운 착륙 → 지상 정지
          S.altMSL = floor; S.agl = 0;
          S.onGround = true; S.vF = 0; S.vS = 0; S.vU = 0; S.yawRate = 0; S.pitchDeg = 0; S.rollDeg = 0;
          S.lastLandAt = now;
          try { host.world.touchdown(); } catch (e) {}
          host.showToast('🛬 착륙 완료 — 콜렉티브 ▲ 상승으로 다시 이륙', 1900);
        } else {
          S.altMSL = Math.max(S.altMSL, floor);
          triggerCrash(water ? 'water' : 'terrain');
          return;
        }
      }
    }
    S.pos = C.Cartesian3.fromDegrees(S.lng, S.lat, S.altMSL, C.Ellipsoid.WGS84, S.pos || new C.Cartesian3());
  }

  /* ---------- 추락 · 재출격 · 리셋 ---------- */
  function crashReasonText(kind) {
    if (kind === 'water') return '바다에 추락했습니다';
    if (kind === 'building') return '건물에 충돌했습니다';
    return '지면에 충돌했습니다';
  }
  function showCrashOverlay(kind) {
    var ov = $('crashOverlay'); if (!ov) return;
    var ct = $('coTitle'), cm = $('coMsg'), cs = $('coSub');
    if (ct) ct.textContent = '💥 추락!';
    if (cm) cm.textContent = crashReasonText(kind);
    if (cs) cs.textContent = '잠시 후 ' + (S.preset ? (S.preset.full || S.preset.name) : '출격 지점') + '으로 복귀합니다';
    ov.classList.add('on');
    ov.setAttribute('aria-hidden', 'false');
  }
  function hideCrashOverlay() {
    var ov = $('crashOverlay'); if (!ov) return;
    ov.classList.remove('on');
    ov.setAttribute('aria-hidden', 'true');
  }
  function triggerCrash(kind) {
    if (S.crashed) return;
    S.crashed = true; S.crashKind = kind || 'terrain';
    S.vF = 0; S.vS = 0; S.vU = 0; S.yawRate = 0;
    S.respawnAt = performance.now() + 2400;
    try { host.addShake(2.8); host.flashCrashFx(); host.world.crashBoom(kind === 'water'); } catch (e) {}
    showCrashOverlay(S.crashKind);
  }
  function respawnNow() {
    if (!S.crashed) return false;
    hideCrashOverlay();
    spawnAt(S.preset || PRESETS[0]);
    if (host) host.showToast('🚁 ' + ((S.preset && (S.preset.name || S.preset.full)) || '출격 지점') + '으로 복귀했어요', 2000);
    return true;
  }
  function resetToSpawn() {
    if (!PRESETS.length) return;
    hideCrashOverlay();
    spawnAt(S.preset || PRESETS[0]);
    if (host) host.showToast('🚁 ' + ((S.preset && (S.preset.name || S.preset.full)) || '출격 지점') + '으로 리셋', 1800);
  }

  /* ---------- OSM 3D 건물 충돌 (0.11초 경량 프로브, 전투기와 같은 방식) ---------- */
  var probeSt = { nextAt: 0, checks: 0, hits: 0, enabled: true };
  var probeCarto = null;
  function probeBuilding(now) {
    if (S.crashed || !S.spawned || !probeSt.enabled) return;
    if (now < probeSt.nextAt) return;
    probeSt.nextAt = now + 110;
    if (!host.osmActive()) return;
    if (!scene.sampleHeightSupported || typeof scene.sampleHeight !== 'function') return;
    if (S.agl > 700) return;
    try {
      var excl = apacheModel ? [apacheModel] : [];
      if (!probeCarto) probeCarto = new C.Cartographic();
      var gentle = Math.abs(S.vU) <= P.LAND_VUP && Math.hypot(S.vF, S.vS) * 3.6 <= P.LAND_SPEED && Math.abs(S.rollDeg) <= P.LAND_TILT && Math.abs(S.pitchDeg) <= P.LAND_TILT + 3;
      var grace = now <= S.roofGraceUntil;
      C.Cartographic.fromDegrees(S.lng, S.lat, 0, C.Ellipsoid.WGS84, probeCarto);
      var h0 = scene.sampleHeight(probeCarto, excl, 4.0);
      probeSt.checks++;
      if (typeof h0 === 'number' && isFinite(h0) && h0 > S.groundH + 6 && S.altMSL <= h0 + 3.5 && !host.world.inDestroyZone(S.lat, S.lng)) {
        // 느리고 수평으로 내려앉으면 — 평평한 옥상에 부드럽게 착륙!
        if (gentle && S.vU <= 0.02 && S.altMSL <= h0 + M.GEAR_CLEAR + 0.8 && !grace) {
          S.roofMsl = h0; S.onGround = true; S.groundH = h0;
          S.altMSL = h0 + M.GEAR_CLEAR; S.agl = 0;
          S.vF = 0; S.vS = 0; S.vU = 0; S.yawRate = 0; S.pitchDeg = 0; S.rollDeg = 0;
          try { host.world.touchdown(); } catch (et) {}
          host.showToast('🛬 옥상 착륙 완료 — 콜렉티브 ▲ 상승으로 다시 이륙', 1900);
          return;
        }
        if (!grace) { probeSt.hits++; triggerCrash('building'); return; }
      }
      if (Math.hypot(S.vF, S.vS) > 4) {
        var ah = destPoint(S.lat, S.lng, S.heading, 14);
        var ghA = host.groundHeightAt(ah.lat, ah.lng);
        C.Cartographic.fromDegrees(ah.lng, ah.lat, 0, C.Ellipsoid.WGS84, probeCarto);
        var h1 = scene.sampleHeight(probeCarto, excl, 4.0);
        if (typeof h1 === 'number' && isFinite(h1) && h1 > ghA + 6 && S.altMSL <= h1 + 3.5 && !host.world.inDestroyZone(ah.lat, ah.lng) && !grace) {
          probeSt.hits++; triggerCrash('building'); return;
        }
      }
    } catch (e) {}
  }

  /* ==========================================================================
   *  9. 카메라 — 3인칭 체이스 · 콕핏 · TADS 조종캠 (FLIR)
   * ========================================================================== */
  var camSt = { init: false, pos: null, look: null, fov: 60 };
  var camTs = { dir: null, up: null, eye: null };
  /* v3.3.1: 3인칭 체이스 프레임 — 뒤 30m·위 6.2m, 시선은 기체 기수 앞·로터 허브 높이(수평 아래 6°).
   *  이전(뒤 13.5m·위 4.6m + 시선이 기체 위쪽)은 아파치가 화면 아래로 빠져 로터 끝만 걸렸다.
   *  이제 로터 원반 50~61% · 동체 58~81% · 수평선 31% — 기체 전체가 화면 아래-중앙에 보인다. */
  var CHASE = { back: 30, up: 6.2, lookFwd: 29.8, lookUp: -3.1, backP: 32, upP: 6.4, lookFwdP: 31.9, lookUpP: -2.7 };

  function setView(m) {
    view = (m === 'cockpit' || m === 'tads') ? m : 'chase';
    document.body.classList.toggle('ap-view-cockpit', view === 'cockpit');
    document.body.classList.toggle('ap-view-tads', view === 'tads');
    var vt = $('viewTxt'); if (vt) vt.textContent = view === 'tads' ? 'TADS' : (view === 'cockpit' ? '콕핏' : '3인칭');
    var vb = $('viewBtn'); if (vb) vb.classList.toggle('on', view !== 'chase');
    camSt.init = false;
    try { layoutSafety(true); } catch (eLv) {}
  }
  function toggleView() {
    var next = view === 'chase' ? 'cockpit' : (view === 'cockpit' ? 'tads' : 'chase');
    setView(next);
    if (host) host.showToast(next === 'tads' ? '🎯 TADS 조준캠 — FLIR 틴트 · 화면 중앙 십자선이 무장 조준점' :
      (next === 'cockpit' ? '🚁 콕핏 시점 — 파일럿 시야 (+ 회전자 힌트)' : '🚁 3인칭 체이스 시점 — 아파치 전체 · 회전자 확인'), 1600);
  }

  function updateCamera(dt) {
    if (!C || !camera || !S.pos) return;
    if (!(dt > 0)) dt = 0.016;
    if (dt > 0.05) dt = 0.05;
    var w = (viewer.canvas && viewer.canvas.clientWidth) || window.innerWidth;
    var h = (viewer.canvas && viewer.canvas.clientHeight) || window.innerHeight;
    var portrait = h > w;
    var fovDeg = 60;
    var shake = host.getShake();
    var tSec = performance.now() * 0.001;

    if (!camTs.dir) { camTs.dir = new C.Cartesian3(); camTs.up = new C.Cartesian3(); camTs.eye = new C.Cartesian3(); }

    if (view === 'tads') {
      // TADS 조준캠: 기수 터릿(전방 8.05m) — 기수 아래 6°로 살짝 내려다보는 줌 시야
      localToWorld(M.EYE_TADS.fwd, M.EYE_TADS.left, M.EYE_TADS.up, camTs.eye);
      var dRad = toRad(TADS_DOWN_DEG);
      var cd = Math.cos(dRad), sd = Math.sin(dRad);
      camTs.dir.x = AX.fwd.x * cd - AX.upB.x * sd; camTs.dir.y = AX.fwd.y * cd - AX.upB.y * sd; camTs.dir.z = AX.fwd.z * cd - AX.upB.z * sd;
      camTs.up.x = AX.upB.x * cd + AX.fwd.x * sd; camTs.up.y = AX.upB.y * cd + AX.fwd.y * sd; camTs.up.z = AX.upB.z * cd + AX.fwd.z * sd;
      fovDeg = portrait ? 44 : 36;
    } else if (view === 'cockpit') {
      // 콕핏: 파일럿 눈높이 (기수 앞 3.15m · 위 1.16m)
      localToWorld(M.EYE_COCKPIT.fwd, M.EYE_COCKPIT.left, M.EYE_COCKPIT.up, camTs.eye);
      C.Cartesian3.clone(AX.fwd, camTs.dir);
      C.Cartesian3.clone(AX.upB, camTs.up);
      fovDeg = portrait ? 80 : 72;
    } else {
      // 3인칭 체이스: 뒤 30m · 위 6.2m — 동체·메인로터·테일로터가 모두 화면 아래-중앙(하단 50~81%)에 들어오게 프레이밍
      if (!camSt.pos) { camSt.pos = new C.Cartesian3(); camSt.look = new C.Cartesian3(); }
      var cBack = portrait ? CHASE.backP : CHASE.back;
      var cUp = portrait ? CHASE.upP : CHASE.up;
      var wantPos = localToWorld(-cBack, 0, cUp, scratch.v4);
      C.Cartesian3.clone(wantPos, scratch.v5);
      C.Cartesian3.add(scratch.v5, C.Cartesian3.multiplyByScalar(AX.fwd, portrait ? CHASE.lookFwdP : CHASE.lookFwd, scratch.v1), scratch.v5);
      C.Cartesian3.add(scratch.v5, C.Cartesian3.multiplyByScalar(AX.upB, portrait ? CHASE.lookUpP : CHASE.lookUp, scratch.v1), scratch.v5);
      if (!camSt.init) {
        C.Cartesian3.clone(wantPos, camSt.pos);
        C.Cartesian3.clone(scratch.v5, camSt.look);
        camSt.init = true;
      } else {
        var kp = 1 - Math.exp(-dt / 0.09);
        camSt.pos.x += (wantPos.x - camSt.pos.x) * kp; camSt.pos.y += (wantPos.y - camSt.pos.y) * kp; camSt.pos.z += (wantPos.z - camSt.pos.z) * kp;
        camSt.look.x += (scratch.v5.x - camSt.look.x) * kp; camSt.look.y += (scratch.v5.y - camSt.look.y) * kp; camSt.look.z += (scratch.v5.z - camSt.look.z) * kp;
      }
      // 카메라가 지면에 파묻히지 않게 최소 높이 보정
      try {
        var cc = C.Cartographic.fromCartesian(camSt.pos, C.Ellipsoid.WGS84, scratch.carto);
        var clat = C.Math.toDegrees(cc.latitude), clng = C.Math.toDegrees(cc.longitude);
        var cgh = host.groundHeightAt(clat, clng) + 2.5;
        if (cc.height < cgh) {
          cc.height = cgh;
          C.Cartographic.toCartesian(cc, C.Ellipsoid.WGS84, camSt.pos);
        }
      } catch (e) {}
      C.Cartesian3.clone(camSt.pos, camTs.eye);
      C.Cartesian3.subtract(camSt.look, camSt.pos, camTs.dir);
      C.Cartesian3.normalize(camTs.dir, camTs.dir);
      // up = 지구 중심 반대(수직)를 시선에 직교화
      C.Cartesian3.normalize(camSt.pos, camTs.up);
      var du = C.Cartesian3.dot(camTs.up, camTs.dir);
      camTs.up.x -= camTs.dir.x * du; camTs.up.y -= camTs.dir.y * du; camTs.up.z -= camTs.dir.z * du;
      C.Cartesian3.normalize(camTs.up, camTs.up);
      fovDeg = portrait ? 54 : 62;
    }

    // 충돌·폭발 셰이크 (공유 shakeFx.amp) — 카메라 미세 진동
    if (shake > 0.001) {
      var jx = (Math.sin(tSec * 53) + 0.6 * Math.sin(tSec * 97 + 1.3)) * 0.5 * shake;
      var jy = (Math.sin(tSec * 61 + 0.7) + 0.6 * Math.sin(tSec * 113 + 2.1)) * 0.5 * shake;
      camTs.eye.x += AX.left.x * jx * 0.35 + AX.upB.x * jy * 0.28;
      camTs.eye.y += AX.left.y * jx * 0.35 + AX.upB.y * jy * 0.28;
      camTs.eye.z += AX.left.z * jx * 0.35 + AX.upB.z * jy * 0.28;
    }
    try { camera.setView({ destination: camTs.eye, orientation: { direction: camTs.dir, up: camTs.up } }); } catch (e) {}
    try {
      var rad = toRad(fovDeg);
      if (Math.abs(camera.frustum.fov - rad) > 0.0015) camera.frustum.fov = rad;
      camSt.fov = fovDeg;
    } catch (e2) {}
  }

  /* ==========================================================================
   *  10. HUD · 스폰 목록 · 프레임 파이프라인 · 공개 API
   * ========================================================================== */
  var hudCache = {};
  function sTxt(id, s) {
    if (hudCache[id] === s) return;
    hudCache[id] = s;
    var el = $(id);
    if (el) el.textContent = s;
  }
  function updateHudText() {
    if (!S.spawned) return;
    var hspd = Math.hypot(S.vF, S.vS);
    sTxt('apSpd', String(Math.round(hspd * 3.6)));
    sTxt('apSpdSub', Math.round(hspd * 1.94384) + ' kt');
    sTxt('apAlt', fmtInt(S.altMSL));
    sTxt('apAltSub', 'AGL ' + fmtInt(Math.max(0, S.agl)) + 'm');
    sTxt('apVs', (S.vU >= 0 ? '+' : '') + S.vU.toFixed(1));
    var col = effectiveCol();
    var hov = Math.abs(col) < P.COL_DETENT;
    sTxt('apColSub', S.onGround ? '지상' : (hov ? '호버' : (col > 0 ? '상승 ' + Math.round(col * 100) + '%' : '하강 ' + Math.round(-col * 100) + '%')));
    var hdg = Math.round(wrap360(S.heading)) % 360;
    sTxt('apHdg', ('00' + hdg).slice(-3));
    sTxt('apHdgSub', cardinal(hdg));
    // 무장
    sTxt('apAmmoGun', String(W.gun.ammo));
    sTxt('apAmmoRocket', String(W.rocket.ammo));
    sTxt('apAmmoHellfire', String(W.hellfire.ammo));
    var gb = $('apGunBtn'), rb = $('apRocketBtn'), hb = $('apHellfireBtn'), rlb = $('apReloadBtn');
    var gunHeld = W.held.gun || !!keys['g'], rockHeld = W.held.rocket || !!keys['f'], hellHeld = W.held.hellfire || !!keys['b'];
    if (gb) { gb.classList.toggle('held', gunHeld); gb.classList.toggle('empty', W.gun.ammo <= 0); gb.classList.toggle('rel', W.gun.reloadT > 0); }
    if (rb) { rb.classList.toggle('held', rockHeld || W.rocket.salvoLeft > 0); rb.classList.toggle('empty', W.rocket.ammo <= 0); rb.classList.toggle('rel', W.rocket.reloadT > 0); }
    if (hb) { hb.classList.toggle('held', hellHeld); hb.classList.toggle('empty', W.hellfire.ammo <= 0); hb.classList.toggle('rel', W.hellfire.reloadT > 0); }
    if (rlb) rlb.classList.toggle('rel', W.gun.reloadT > 0 || W.rocket.reloadT > 0 || W.hellfire.reloadT > 0);
    // 조준 거리
    if (AIM.valid) sTxt('apAimLbl', '◎ TGT ' + fmtInt(AIM.dist) + 'm');
    sTxt('apFlirRng', 'RNG ' + (AIM.valid ? fmtInt(AIM.dist) + 'm' : '—'));
    var posStr = S.lat.toFixed(4) + '°N ' + S.lng.toFixed(4) + '°E';
    sTxt('apFlirPos', posStr);
    var ck = $('apCkHud');
    if (ck) ck.textContent = 'SPD ' + Math.round(hspd * 3.6) + ' km/h · ALT ' + fmtInt(S.altMSL) + 'm · HDG ' + ('00' + hdg).slice(-3) + '° · ' + (S.onGround ? 'GND' : (hov ? 'HOVER' : (col > 0 ? 'CLIMB' : 'DESCENT')));
  }
  function updateAdiApache() {
    var el = $('apAdiInner'); if (!el) return;
    var p = clamp(S.pitchDeg, -45, 45) * 1.25;
    el.style.transform = 'rotate(' + (-S.rollDeg).toFixed(1) + 'deg) translateY(' + p.toFixed(1) + 'px)';
  }

  function updateSpawnUI() {
    var el = $('airportName');
    if (el && S.preset) el.textContent = (S.preset.flag ? S.preset.flag + ' ' : '') + S.preset.name;
  }
  function updateHint() {
    var hint = $('hint');
    if (hint) hint.textContent = '🚁 아파치: 왼쪽 콜렉티브(▲상승·가운데 호버·▼하강) · 오른쪽 스틱(▲전진·▼제동·◀▶선회) · 왼쪽 무장 4버튼 · 🎥 시점(체이스/콕핏/TADS)';
  }

  /* ---------- 스폰 ---------- */
  function spawnAt(preset) {
    if (!preset) preset = PRESETS[0];
    S.preset = preset;
    S.lat = preset.lat; S.lng = preset.lng;
    S.heading = preset.heading || 0;
    S.groundH = host.groundHeightAt(S.lat, S.lng);
    var alt;
    if (preset.isAirborne) {
      var sa = null;
      try { sa = host.airborne.safeAlt(preset.id); } catch (e) {}
      alt = Math.max(sa || preset.alt || 400, S.groundH + 150);
      S.onGround = false;
    } else {
      alt = S.groundH + (preset.agl || 180);
      S.onGround = false;
    }
    S.altMSL = alt;
    S.agl = S.altMSL - S.groundH - M.GEAR_CLEAR;
    S.pitchDeg = 0; S.rollDeg = 0;
    S.vF = 0; S.vS = 0; S.vU = 0; S.yawRate = 0;
    S.crashed = false; S.crashKind = null; S.respawnAt = 0;
    S.roofMsl = 0; S.roofGraceUntil = 0;
    S.spawned = true;
    S.pos = C.Cartesian3.fromDegrees(S.lng, S.lat, S.altMSL, C.Ellipsoid.WGS84, S.pos || new C.Cartesian3());
    input.stickX = 0; input.stickY = 0; input.col = 0; kcol = 0; keys = {};
    resetWeapons();
    hideCrashOverlay();
    try { host.world.clearDestroyZones(); } catch (e) {}
    AIM.nextAt = 0; AIM.valid = false;
    camSt.init = false;
    computeAxes();
    computeAimPoint(true);
    resetStickKnob();
    updateColUI();
    updateSpawnUI();
    updateHint();
    try { host.setLocLabel(preset.label || preset.name, preset.isWorld ? 'world' : (preset.isAirborne ? 'canyon' : 'city')); } catch (e2) {}
    updateHudText();
  }

  function buildSpawnList(box) {
    if (!PRESETS.length) buildPresets();
    var html = '';
    var cities = PRESETS.filter(function (p) { return !p.isAirborne; });
    var canyons = PRESETS.filter(function (p) { return p.isCanyon; });
    var worlds = PRESETS.filter(function (p) { return p.isWorld; });
    html += '<div class="ap-block"><div class="ap-head">🚁 아파치 출격 지점 <small>공중 호버 스폰 · 자동 호버 · 풀무장 (전투기와 완전 분리 모듈)</small></div><div class="ap-rw">';
    cities.forEach(function (p) {
      html += '<button class="rwBtn apSpBtn' + (S.preset === p && active ? ' active' : '') + '" data-apsp="' + p.id + '">' + p.flag + ' ' + p.name + '<small>' + p.desc + ' · ' + Math.round(p.agl) + 'm · 방위 ' + p.heading + '°</small></button>';
    });
    html += '</div></div>';
    html += '<div class="ap-block"><div class="ap-head">🏔️ 협곡 출격 <small>아파치 공중 호버 스폰 · 지형 위 안전 고도</small></div><div class="ap-rw">';
    canyons.forEach(function (p) {
      html += '<button class="rwBtn apSpBtn cyBtn' + (S.preset === p && active ? ' active' : '') + '" data-apsp="' + p.id + '">' + p.flag + ' ' + p.name + '<small>' + p.desc + ' · ' + fmtInt(p.alt) + 'm · 방위 ' + p.heading + '°</small></button>';
    });
    html += '</div></div>';
    html += '<div class="ap-block"><div class="ap-head">🌍 세계 워프 <small>아파치 공중 호버 스폰 · ' + worlds.length + '곳</small></div><div class="wGrid">';
    worlds.forEach(function (p) {
      html += '<button class="rwBtn apSpBtn wdBtn' + (S.preset === p && active ? ' active' : '') + '" data-apsp="' + p.id + '">' + p.flag + ' ' + p.name + '<small>' + p.desc + '</small></button>';
    });
    html += '</div></div>';
    var tmp = document.createElement('div');
    tmp.innerHTML = html;
    while (tmp.firstChild) box.appendChild(tmp.firstChild);
    var btns = box.querySelectorAll('.apSpBtn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function () {
        var p = presetById(this.dataset.apsp);
        if (!p) return;
        if (!active) { try { host.closeModals(); } catch (e) {} return; }
        spawnAt(p);
        try { host.closeModals(); host.showToast(p.toast || ('🚁 ' + p.name + ' 출격!'), 2200); } catch (e) {}
      });
    }
  }

  /* ---------- 프레임 파이프라인 ---------- */
  var acc = 0;
  function frame(dt, now) {
    if (!ready || !active || !S.spawned) return;
    if (!(dt > 0)) dt = 0.016;
    if (dt > 0.1) dt = 0.1;
    // --- 고정 스텝 물리 ---
    if (dbg().indexOf('nophys') < 0) {
      acc += dt;
      var iter = 0;
      while (acc >= P.STEP && iter < 6) { physStep(P.STEP); acc -= P.STEP; iter++; }
      if (iter === 6) acc = 0;
      if (S.crashed) acc = 0;
    }
    // --- 모델 · 회전자 ---
    updateModel(dt, now);
    // --- 무장 · 조준 ---
    updateWeapons(dt);
    // --- 공유 월드 폭발/퍼프/크레이터/플래시 갱신 ---
    try { host.world.updateFx(dt); } catch (e) {}
    // --- 카메라 (무장 조준 레이캐스트가 카메라 방향을 쓰므로 카메라 먼저!) ---
    computeAxes();
    updateCamera(dt);
    computeAimPoint(false);
    // --- 건물 충돌 프로브 ---
    probeBuilding(now);
    // --- 추락 후 자동 복귀 ---
    if (S.crashed && now > S.respawnAt) respawnNow();
    // --- HUD (매 프레임 가벼운 것만) ---
    updateAdiApache();
    updateColUI();
    if (Math.floor(now / 120) !== frame._lastHud) { frame._lastHud = Math.floor(now / 120); updateHudText(); }
    // OSM 건물 표시 고도 동기화
    try { host.world.syncOsm(S.altMSL); } catch (e2) {}
  }

  function slowTick() {
    if (!active || !S.spawned) return;
    var c = S.pos ? C.Cartographic.fromCartesian(S.pos) : null;
    if (!c) return;
    var lat = C.Math.toDegrees(c.latitude), lng = C.Math.toDegrees(c.longitude);
    var cc = $('locCoords'), ca = $('locAlt');
    if (cc) cc.textContent = lat.toFixed(4) + ', ' + lng.toFixed(4);
    if (ca) ca.textContent = fmtInt(Math.max(0, c.height)) + 'm';
    // 지역명: 프리셋 근처 → 프리셋 라벨, 바다/육지 → 근접 지명
    var np = nearPreset(lat, lng);
    var nm, kind;
    if (np) { nm = np.label || np.name; kind = np.isWorld ? 'world' : 'canyon'; }
    else {
      var land = host.isLand(lat, lng);
      if (land === false) { nm = host.seaLabel(lat, lng); kind = 'sea'; }
      else { nm = host.proximityLabel(lat, lng); kind = 'fallback'; }
    }
    try { host.setLocLabel(nm, kind); } catch (e) {}
    // 지형 타일 늦게 로드돼 지면이 올라온 경우 자동 보정 (지하 매몰 방지)
    if (!S.crashed) {
      var gh = host.groundHeightAt(lat, lng);
      if (S.onGround) {
        // 지면 또는 옥상 착지 상태 유지
        S.groundH = Math.max(gh, S.roofMsl || 0);
        if (Math.abs(S.altMSL - (S.groundH + M.GEAR_CLEAR)) > 0.1) { S.altMSL = S.groundH + M.GEAR_CLEAR; S.pos = C.Cartesian3.fromDegrees(S.lng, S.lat, S.altMSL, C.Ellipsoid.WGS84, S.pos); }
      } else {
        S.groundH = gh;
        S.agl = S.altMSL - gh - M.GEAR_CLEAR;
        if (S.agl < 0 && S.agl > -80) {
          // 스폰 직후 지형 샘플이 늦게 올라온 경우: 안전하게 지면 위로 올려줌
          S.altMSL = gh + M.GEAR_CLEAR + 40;
          S.pos = C.Cartesian3.fromDegrees(S.lng, S.lat, S.altMSL, C.Ellipsoid.WGS84, S.pos);
          S.agl = 40;
          host.showToast('⛰ 지형 고도 보정 — 지면 위로 안전하게 올렸어요', 1600);
        }
      }
    }
  }
  function fastTick() {
    if (!active || !S.spawned) return;
    updateHudText();
    updateAudio();
    try { layoutSafety(false); } catch (eL) {}
    try { host.minimapTick(); } catch (e) {}
  }

  /* ---------- 키보드 (디스패처가 apache 모드일 때만 호출) ---------- */
  function onKeyDown(e) {
    if (modalOpenLocal()) return;
    ensureAudio();
    var kk = (e.key || '').toLowerCase();
    if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' ', 'shift'].indexOf(kk) >= 0) { try { e.preventDefault(); } catch (e0) {} }
    keys[kk] = true;
    if (e.repeat) return;
    if (kk === 'c' || kk === 'v') toggleView();
    else if (kk === 'r') resetToSpawn();
    else if (kk === 'm') toggleSound();
    else if (kk === 't') reloadAll();
    else if (kk === 'g') { if (W.gun.cd <= 0) fireGunRound(); }
    else if (kk === 'f') { if (W.rocket.cd <= 0 && W.rocket.salvoLeft === 0) startRocketSalvo(); }
    else if (kk === 'b') { if (W.hellfire.cd <= 0) fireHellfire(); }
  }
  function onKeyUp(e) {
    var kk = (e.key || '').toLowerCase();
    delete keys[kk];
  }
  function modalOpenLocal() {
    try {
      var ids = ['settingsModal', 'airportModal'];
      for (var i = 0; i < ids.length; i++) { var m = $(ids[i]); if (m && m.classList.contains('open')) return true; }
    } catch (e) {}
    return false;
  }

  /* ---------- 활성화 / 비활성화 ---------- */
  function activate() {
    if (!ready) return false;
    if (!C) { C = host.C; viewer = host.viewer; scene = host.scene; camera = host.camera; initScratch(); }
    document.body.classList.add('ap-active');
    ensureDom();
    buildPools();
    initAudio();
    if (!PRESETS.length) buildPresets();
    if (!S.spawned) {
      spawnAt(PRESETS[0]);
    } else {
      // 복귀: 이전 위치 유지하되 크래시 상태면 초기화
      if (S.crashed) { S.crashed = false; hideCrashOverlay(); }
      S.pos = C.Cartesian3.fromDegrees(S.lng, S.lat, S.altMSL, C.Ellipsoid.WGS84, S.pos || new C.Cartesian3());
      resetStickKnob(); updateColUI();
    }
    active = true;
    loadModel();
    syncSoundFromHost();
    ensureAudio();
    setRotorActive(true);
    setView(view);
    updateSpawnUI();
    updateHint();
    updateHudText();
    updateColUI();
    AIM.nextAt = 0;
    camSt.init = false;
    try { layoutSafety(true); } catch (eLs) {}
    return true;
  }
  function deactivate() {
    active = false;
    document.body.classList.remove('ap-active', 'ap-view-cockpit', 'ap-view-tads');
    setRotorActive(false);
    keys = {}; input.stickX = 0; input.stickY = 0;
    W.held.gun = false; W.held.rocket = false; W.held.hellfire = false;
    try { resetStickKnob(); } catch (e) {}
    hideApacheEntities();
    hideCrashOverlay();
    try { hudResetInline(); } catch (e2) {}
  }

  function pose() {
    if (!S.spawned) return null;
    return { pos: S.pos, heading: S.heading, altMSL: S.altMSL, V: Math.hypot(S.vF, S.vS), airport: null };
  }

  /* ---------- 디버그/검증 상태 ---------- */
  function countActive(arr) { var n = 0; for (var i = 0; i < arr.length; i++) if (arr[i] && arr[i].active) n++; return n; }
  function state() {
    var ws = null;
    try { ws = host.world.stats ? host.world.stats() : null; } catch (e) {}
    return {
      version: VERSION, ready: ready, active: active, view: view,
      lat: S.lat, lng: S.lng, altMSL: S.altMSL, agl: S.agl, groundH: S.groundH,
      heading: S.heading, pitchDeg: S.pitchDeg, rollDeg: S.rollDeg,
      vF: S.vF, vS: S.vS, vU: S.vU, speedKmh: Math.hypot(S.vF, S.vS) * 3.6,
      onGround: S.onGround, crashed: S.crashed, crashKind: S.crashKind, roofMsl: S.roofMsl || 0,
      collective: effectiveCol(), stickX: input.stickX, stickY: input.stickY,
      rotorSpin: S.rotorSpin, tailSpin: S.tailSpin, spinAngle: S.spinAngle,
      modelLoaded: !!apacheModel, modelProcedural: modelProcedural, modelFailed: modelFailed,
      preset: S.preset ? S.preset.id : null,
      ammo: { gun: W.gun.ammo, rocket: W.rocket.ammo, hellfire: W.hellfire.ammo },
      reloadT: { gun: W.gun.reloadT, rocket: W.rocket.reloadT, hellfire: W.hellfire.reloadT },
      shots: { gun: W.shots.gun, rocket: W.shots.rocket, hellfire: W.shots.hellfire },
      impacts: { gun: W.impacts.gun, rocket: W.impacts.rocket, hellfire: W.impacts.hellfire },
      projectiles: { tracers: countActive(tracers), rockets: countActive(rockets), hellfires: countActive(hellfires), salvoLeft: W.rocket.salvoLeft },
      aim: { valid: AIM.valid, lat: AIM.lat, lng: AIM.lng, h: AIM.h, dist: AIM.dist },
      audio: { on: au.on, state: au.ctx ? au.ctx.state : 'none', built: au.built, rotorActive: au.rotorActive, sfx: au.sfx },
      probe: { checks: probeSt.checks, hits: probeSt.hits, enabled: probeSt.enabled },
      world: ws
    };
  }
  function teleport(lat, lng, alt, hdg) {
    if (!S.spawned) { buildPresets(); S.preset = PRESETS[0]; S.spawned = true; S.pos = new C.Cartesian3(); }
    S.lat = lat; S.lng = lng;
    S.groundH = host.groundHeightAt(lat, lng);
    S.altMSL = alt == null ? S.groundH + 200 : alt;
    S.agl = S.altMSL - S.groundH - M.GEAR_CLEAR;
    if (hdg != null) S.heading = hdg;
    S.vF = 0; S.vS = 0; S.vU = 0; S.yawRate = 0; S.pitchDeg = 0; S.rollDeg = 0;
    S.crashed = false; S.crashKind = null; S.onGround = false;
    S.roofMsl = 0; S.roofGraceUntil = 0;
    S.pos = C.Cartesian3.fromDegrees(S.lng, S.lat, S.altMSL, C.Ellipsoid.WGS84, S.pos || new C.Cartesian3());
    AIM.nextAt = 0; camSt.init = false;
    computeAxes(); computeAimPoint(true);
    return state();
  }

  /* ---------- 공개 API ---------- */
  var AP = {
    version: VERSION,
    init: function (hostObj) {
      host = hostObj; C = host.C; viewer = host.viewer; scene = host.scene; camera = host.camera;
      initScratch(); ready = true;
    },
    isReady: function () { return ready; },
    isActive: function () { return active; },
    activate: activate,
    deactivate: deactivate,
    frame: frame,
    slowTick: slowTick,
    fastTick: fastTick,
    buildSpawnList: buildSpawnList,
    onKeyDown: onKeyDown,
    onKeyUp: onKeyUp,
    toggleView: toggleView,
    setView: setView,
    resetToSpawn: resetToSpawn,
    respawnNow: respawnNow,
    toggleSound: toggleSound,
    pose: pose,
    state: state,
    // --- 검증/테스트 훅 ---
    teleport: teleport,
    spawnPreset: function (id) { if (!PRESETS.length) buildPresets(); var p = presetById(id); if (p) { spawnAt(p); return true; } return false; },
    setCollective: function (v) { input.col = clamp(+v || 0, -1, 1); if (Math.abs(input.col) < P.COL_DETENT) input.col = 0; kcol = 0; updateColUI(); return input.col; },
    setStick: function (x, y) { input.stickX = clamp(+x || 0, -1, 1); input.stickY = clamp(+y || 0, -1, 1); return { x: input.stickX, y: input.stickY }; },
    hold: function (key, on) { if (key in W.held) { W.held[key] = !!on; return true; } return false; },
    fire: function (key) {
      if (key === 'gun') return fireGunRound();
      if (key === 'rocket') return startRocketSalvo();
      if (key === 'hellfire') return fireHellfire();
      return false;
    },
    reload: reloadAll,
    presets: function () { if (!PRESETS.length) buildPresets(); return PRESETS.map(function (p) { return { id: p.id, name: p.name, flag: p.flag, lat: p.lat, lng: p.lng, alt: p.alt || null, agl: p.agl || null, heading: p.heading, isWorld: !!p.isWorld, isCanyon: !!p.isCanyon }; }); }
  };
  window.ApacheModule = AP;
  try {
    window.__khs = {
      state: state, teleport: teleport, spawn: function (id) { return AP.spawnPreset(id); },
      setCollective: AP.setCollective, setStick: AP.setStick, hold: AP.hold, fire: AP.fire, reload: AP.reload,
      setView: setView, toggleView: toggleView, presets: AP.presets,
      crash: function (kind) { triggerCrash(kind || 'terrain'); return state(); },
      respawn: respawnNow, reset: resetToSpawn, toggleSound: toggleSound,
      frameStep: function (dt) { dt = +dt || 0.016; var n = Math.max(1, Math.round(dt / P.STEP)); for (var i = 0; i < n; i++) { physStep(P.STEP); updateWeapons(P.STEP); host.world.updateFx(P.STEP); } updateModel(dt, performance.now()); updateCamera(dt); computeAimPoint(true); updateHudText(); return state(); }
    };
  } catch (e) {}
})();
