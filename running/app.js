'use strict';
/* =========================================================
 * 런 트래커
 *  - 러닝 기록 측정 (거리·시간·페이스·칼로리·1km 구간)
 *  - 일별 기록 저장 (브라우저 localStorage)
 *  - 지도에 실시간 위치와 이동 경로 표시
 *    (Google Maps API 키가 있으면 Google 지도, 없으면 OpenStreetMap)
 * ========================================================= */

const $ = (s, r = document) => r.querySelector(s);

// ---------- 저장소 ----------
const KEYS = { runs: 'rt.runs.v1', active: 'rt.active.v1', settings: 'rt.settings.v1' };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; }
    catch { toast('저장 공간이 부족합니다. 설정에서 백업 후 오래된 기록을 지워주세요.'); return false; }
  },
  del(k) { try { localStorage.removeItem(k); } catch { /* 무시 */ } },
};

let settings = Object.assign({ gmapsKey: '', weight: 65, voice: true, maxAccuracy: 35 }, store.get(KEYS.settings, {}));
let runs = store.get(KEYS.runs, []); // 저장된 기록 (최신이 앞)

// ---------- 계산·표시 도우미 ----------
const toRad = Math.PI / 180;
function dist(a, b) { // 두 좌표 사이 거리(m), 하버사인 공식
  const dLat = (b.lat - a.lat) * toRad, dLng = (b.lng - a.lng) * toRad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(s)));
}
const pad = n => String(n).padStart(2, '0');
function fmtTime(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${pad(m)}:${pad(x)}` : `${pad(m)}:${pad(x)}`;
}
function fmtPace(secPerKm) {
  if (!isFinite(secPerKm) || secPerKm <= 0 || secPerKm >= 3600) return `-'--"`;
  let m = Math.floor(secPerKm / 60), s = Math.round(secPerKm % 60);
  if (s === 60) { m += 1; s = 0; }
  return `${m}'${pad(s)}"`;
}
const fmtKm = m => (m / 1000).toFixed(2);
const kcalOf = meters => Math.round(settings.weight * (meters / 1000) * 1.036); // 달리기 약 1kcal/kg/km
function dateKey(ts) { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
function dayLabel(key) { const [y, m, d] = key.split('-').map(Number); const dt = new Date(y, m - 1, d); return `${m}월 ${d}일 (${WEEK[dt.getDay()]})`; }
function clockLabel(ts) { const d = new Date(ts); const h = d.getHours(); return `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${pad(d.getMinutes())}`; }

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}

// =========================================================
// 지도 (Google Maps ↔ OpenStreetMap(Leaflet) 공통 인터페이스)
// =========================================================
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.async = true;
    s.onload = res; s.onerror = () => rej(new Error('load failed: ' + src)); document.head.appendChild(s);
  });
}
function loadGoogle(key) {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('timeout')), 15000);
    window.__gmReady = () => { clearTimeout(timer); res(); };
    window.gm_authFailure = () => toast('Google Maps API 키 인증에 실패했습니다. 설정에서 키를 확인하거나 비워두세요.');
    loadScript(`https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&callback=__gmReady&v=weekly&language=ko&region=KR`)
      .catch(e => { clearTimeout(timer); rej(e); });
  });
}
const MapLib = {
  kind: null,
  ready: (async () => {
    if (settings.gmapsKey) {
      try { await loadGoogle(settings.gmapsKey); MapLib.kind = 'google'; return; }
      catch { toast('Google 지도를 불러오지 못해 OpenStreetMap으로 표시합니다.'); }
    }
    const css = document.createElement('link'); css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(css);
    await loadScript('https://unpkg.com/leaflet@1.9.4/dist/leaflet.js');
    MapLib.kind = 'leaflet';
  })(),
};

class MapView {
  constructor(el) {
    this.el = el; this.map = null; this.lines = []; this.markers = []; this.cur = null; this.accCircle = null;
    this.onUserMove = null;
    this.ready = MapLib.ready.then(() => this._init()).catch(() => {
      el.innerHTML = '<div class="map-empty">지도를 불러올 수 없습니다.<br>인터넷 연결을 확인하세요. 기록 측정은 계속됩니다.</div>';
    });
  }
  get g() { return MapLib.kind === 'google'; }
  _init() {
    const c = { lat: 37.5665, lng: 126.978 }; // 기본: 서울시청
    if (this.g) {
      this.map = new google.maps.Map(this.el, {
        center: c, zoom: 16, disableDefaultUI: true, zoomControl: true,
        zoomControlOptions: { position: google.maps.ControlPosition.RIGHT_TOP },
        gestureHandling: 'greedy', clickableIcons: false,
      });
      this.map.addListener('dragstart', () => this.onUserMove && this.onUserMove());
    } else {
      this.map = L.map(this.el, { zoomControl: false }).setView([c.lat, c.lng], 16);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19, attribution: '&copy; OpenStreetMap',
      }).addTo(this.map);
      L.control.zoom({ position: 'topright' }).addTo(this.map);
      this.map.on('dragstart', () => this.onUserMove && this.onUserMove());
    }
  }
  setCurrent(lat, lng, acc) {
    if (!this.map) return;
    if (this.g) {
      const p = { lat, lng };
      if (!this.cur) {
        this.accCircle = new google.maps.Circle({ map: this.map, center: p, radius: acc, clickable: false,
          fillColor: '#1a73e8', fillOpacity: 0.15, strokeOpacity: 0 });
        this.cur = new google.maps.Marker({ map: this.map, position: p, zIndex: 999, clickable: false,
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: '#1a73e8', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 3 } });
      } else { this.cur.setPosition(p); this.accCircle.setCenter(p); this.accCircle.setRadius(acc); }
    } else {
      const p = [lat, lng];
      if (!this.cur) {
        this.accCircle = L.circle(p, { radius: acc, stroke: false, fillColor: '#1a73e8', fillOpacity: 0.15, interactive: false }).addTo(this.map);
        this.cur = L.circleMarker(p, { radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1, interactive: false }).addTo(this.map);
      } else { this.cur.setLatLng(p); this.accCircle.setLatLng(p); this.accCircle.setRadius(acc); }
    }
  }
  center(lat, lng, zoom) {
    if (!this.map) return;
    if (this.g) { this.map.panTo({ lat, lng }); if (zoom) this.map.setZoom(zoom); }
    else if (zoom) this.map.setView([lat, lng], zoom); else this.map.panTo([lat, lng]);
  }
  newLine(color, weight = 6) {
    const line = this.g
      ? new google.maps.Polyline({ map: this.map, path: [], strokeColor: color, strokeOpacity: 0.95, strokeWeight: weight })
      : L.polyline([], { color, weight, opacity: 0.95, lineCap: 'round', lineJoin: 'round' }).addTo(this.map);
    this.lines.push(line); return line;
  }
  addPoint(line, lat, lng) {
    if (this.g) line.getPath().push(new google.maps.LatLng(lat, lng)); else line.addLatLng([lat, lng]);
  }
  // 실시간 경로: newSegment=true면 (일시정지 후 재개 등) 새 선을 시작
  appendPoint(lat, lng, newSegment) {
    if (!this.map) return;
    if (newSegment || !this.lines.length) this.newLine('#ff5a1f', 6);
    this.addPoint(this.lines[this.lines.length - 1], lat, lng);
  }
  marker(lat, lng, color, label) {
    if (!this.map) return;
    const m = this.g
      ? new google.maps.Marker({ map: this.map, position: { lat, lng }, title: label, zIndex: 500,
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 9, fillColor: color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 },
          label: { text: label, color: '#fff', fontSize: '10px', fontWeight: '700' } })
      : L.circleMarker([lat, lng], { radius: 9, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 })
          .bindTooltip(label === 'S' ? '출발' : '도착').addTo(this.map);
    this.markers.push(m);
  }
  clear() {
    for (const o of [...this.lines, ...this.markers]) this.g ? o.setMap(null) : o.remove();
    this.lines = []; this.markers = [];
  }
  fit(points) {
    if (!this.map || !points.length) return;
    if (this.g) {
      const b = new google.maps.LatLngBounds(); points.forEach(p => b.extend({ lat: p[0], lng: p[1] }));
      this.map.fitBounds(b, 40);
    } else {
      this.map.invalidateSize(); this.map.fitBounds(L.latLngBounds(points.map(p => [p[0], p[1]])), { padding: [30, 30] });
    }
  }
  refresh() { if (this.map && !this.g) this.map.invalidateSize(); }
}

// =========================================================
// 러닝 측정
// =========================================================
/* run = { id, startedAt, status: 'running'|'paused', elapsedMs, resumedAt, distance,
 *         points: [{lat,lng,e(경과ms),t(시각),brk(새 구간 시작)}], splits: [구간ms...], needBreak } */
let run = null;
let lastFix = null;   // 마지막 GPS 위치
let follow = true;    // 지도가 내 위치를 따라가는지
let wakeLock = null;
let lastSave = 0;

const liveMap = new MapView($('#map-live'));
liveMap.onUserMove = () => setFollow(false);
liveMap.ready.then(() => {
  if (lastFix) { liveMap.setCurrent(lastFix.lat, lastFix.lng, lastFix.acc); liveMap.center(lastFix.lat, lastFix.lng, 17); }
  if (run) redrawLivePath();
});

function elapsed() { return run ? run.elapsedMs + (run.status === 'running' ? Date.now() - run.resumedAt : 0) : 0; }

function redrawLivePath() {
  liveMap.clear();
  run.points.forEach((p, i) => liveMap.appendPoint(p.lat, p.lng, i === 0 || p.brk));
}

function setFollow(on) {
  follow = on; $('#btn-locate').classList.toggle('off', !on);
  if (on && lastFix) liveMap.center(lastFix.lat, lastFix.lng);
}
$('#btn-locate').onclick = () => setFollow(true);

// ---------- GPS ----------
function updateGpsChip(acc) {
  const chip = $('#gps-chip');
  if (acc == null) { chip.className = 'chip wait'; chip.textContent = 'GPS 찾는 중…'; return; }
  const cls = acc <= 15 ? 'good' : acc <= settings.maxAccuracy ? 'mid' : 'bad';
  chip.className = 'chip ' + cls;
  chip.textContent = `GPS ${cls === 'good' ? '양호' : cls === 'mid' ? '보통' : '약함'} ±${Math.round(acc)}m`;
}

function onPosition(pos) {
  const { latitude: lat, longitude: lng, accuracy: acc } = pos.coords;
  const first = !lastFix;
  lastFix = { lat, lng, acc };
  updateGpsChip(acc);
  liveMap.setCurrent(lat, lng, acc);
  if (first) liveMap.center(lat, lng, 17); else if (follow) liveMap.center(lat, lng);

  if (!run || run.status !== 'running') return;
  if (acc > settings.maxAccuracy) return;            // 부정확한 위치는 기록하지 않음

  const p = { lat, lng, e: elapsed(), t: Date.now(), brk: false };
  const last = run.points[run.points.length - 1];
  if (!last || run.needBreak) {                      // 첫 위치 또는 재개 직후
    p.brk = !!last; run.needBreak = false;
    run.points.push(p); liveMap.appendPoint(lat, lng, true); saveActive();
    return;
  }
  const d = dist(last, p), dt = (p.e - last.e) / 1000;
  if (d < Math.max(3, acc * 0.3)) return;            // 제자리 흔들림(GPS 노이즈) 무시
  if (dt > 0 && d / dt > 12) return;                 // 초속 12m(시속 43km) 이상 튐 무시
  run.points.push(p);
  run.distance += d;
  liveMap.appendPoint(lat, lng, false);
  checkSplit();
  if (Date.now() - lastSave > 5000) saveActive();
}

function onGeoError(err) {
  const msg = { 1: '위치 권한이 거부되었습니다. 브라우저 설정에서 위치 권한을 허용해주세요.',
                2: '현재 위치를 확인할 수 없습니다.', 3: 'GPS 응답이 늦어지고 있습니다.' }[err.code] || '위치 오류';
  $('#gps-chip').className = 'chip bad'; $('#gps-chip').textContent = msg.split('.')[0];
  if (err.code === 1) toast(msg);
}

if (!('geolocation' in navigator)) {
  toast('이 브라우저는 위치 기능을 지원하지 않습니다.');
} else if (!window.isSecureContext) {
  toast('위치 기능은 https 주소에서만 동작합니다.');
} else {
  navigator.geolocation.watchPosition(onPosition, onGeoError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

// ---------- 1km 구간 ----------
function checkSplit() {
  while (run.distance >= (run.splits.length + 1) * 1000) {
    const done = run.splits.reduce((a, b) => a + b, 0);
    const ms = elapsed() - done;
    run.splits.push(ms);
    announce(run.splits.length, ms);
  }
}
function announce(km, ms) {
  if (!settings.voice) return;
  try { navigator.vibrate && navigator.vibrate([200, 100, 200]); } catch { /* 무시 */ }
  if ('speechSynthesis' in window) {
    const s = Math.round(ms / 1000);
    const u = new SpeechSynthesisUtterance(`${km}킬로미터. 구간 페이스 ${Math.floor(s / 60)}분 ${s % 60}초. 총 시간 ${fmtTimeSpeech(elapsed())}`);
    u.lang = 'ko-KR'; speechSynthesis.speak(u);
  }
}
function fmtTimeSpeech(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return (h ? `${h}시간 ` : '') + `${m}분 ${s % 60}초`;
}

// ---------- 현재 페이스 (최근 30초 이동) ----------
function currentPace() {
  if (!run || run.status !== 'running' || run.points.length < 2) return NaN;
  const now = elapsed(); let d = 0, i = run.points.length - 1, from = run.points[i].e;
  if (now - run.points[i].e > 15000) return NaN;     // 15초 넘게 이동 없음 → 멈춤
  for (; i > 0 && now - run.points[i - 1].e <= 30000 && !run.points[i].brk; i--) {
    d += dist(run.points[i - 1], run.points[i]); from = run.points[i - 1].e;
  }
  const sec = (now - from) / 1000;
  return d >= 20 && sec > 0 ? sec / (d / 1000) : NaN;
}

// ---------- 화면 갱신 ----------
function renderLive() {
  const ms = elapsed(), d = run ? run.distance : 0;
  $('#s-dist').textContent = fmtKm(d);
  $('#s-time').textContent = fmtTime(ms);
  $('#s-avg').textContent = d >= 50 ? fmtPace(ms / 1000 / (d / 1000)) : `-'--"`;
  const cp = currentPace();
  $('#s-pace').textContent = fmtPace(cp);
  $('#s-speed').textContent = isFinite(cp) ? (3600 / cp).toFixed(1) : '0.0';
  $('#s-kcal').textContent = kcalOf(d);
  $('#s-split').textContent = run && run.splits.length ? fmtPace(run.splits[run.splits.length - 1] / 1000) : `-'--"`;
}
setInterval(renderLive, 500);

function setButtons() {
  const st = run ? run.status : 'idle';
  $('#btn-start').classList.toggle('hidden', st !== 'idle');
  $('#btn-pause').classList.toggle('hidden', st !== 'running');
  $('#btn-resume').classList.toggle('hidden', st !== 'paused');
  $('#btn-stop').classList.toggle('hidden', st === 'idle');
}

// ---------- 화면 꺼짐 방지 ----------
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* 지원하지 않는 기기 */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && run && run.status === 'running') keepAwake(true);
  if (document.visibilityState === 'hidden' && run) saveActive();
});

// ---------- 시작 / 일시정지 / 재개 / 종료 ----------
function saveActive() { if (run) { run.elapsedSnapshot = elapsed(); store.set(KEYS.active, run); lastSave = Date.now(); } }

$('#btn-start').onclick = () => {
  run = { id: Date.now(), startedAt: Date.now(), status: 'running', elapsedMs: 0, resumedAt: Date.now(),
          distance: 0, points: [], splits: [], needBreak: false };
  liveMap.clear(); setFollow(true); keepAwake(true); setButtons(); saveActive();
  if (lastFix && lastFix.acc <= settings.maxAccuracy) onPosition({ coords: { latitude: lastFix.lat, longitude: lastFix.lng, accuracy: lastFix.acc } });
  // 음성 안내는 사용자 동작 후에만 재생되므로 시작 시 짧게 준비
  if (settings.voice && 'speechSynthesis' in window) { const u = new SpeechSynthesisUtterance('러닝을 시작합니다'); u.lang = 'ko-KR'; speechSynthesis.speak(u); }
  toast(lastFix ? '기록을 시작했습니다.' : 'GPS를 찾는 중입니다. 위치가 잡히면 경로가 기록됩니다.');
};
$('#btn-pause').onclick = () => {
  run.elapsedMs = elapsed(); run.status = 'paused'; run.needBreak = true;
  keepAwake(false); setButtons(); saveActive(); toast('일시정지');
};
$('#btn-resume').onclick = () => {
  run.resumedAt = Date.now(); run.status = 'running';
  keepAwake(true); setButtons(); saveActive(); toast('다시 달립니다');
};
$('#btn-stop').onclick = () => {
  if (!confirm('러닝을 종료하고 기록을 저장할까요?')) return;
  run.elapsedMs = elapsed(); run.status = 'paused';
  if (run.distance < 10) {
    if (!confirm('이동 거리가 거의 없습니다. 그래도 저장할까요?\n(취소를 누르면 기록을 버립니다)')) { finishRun(false); return; }
  }
  finishRun(true);
};

function finishRun(save) {
  let saved = null;
  if (save) {
    saved = buildRecord(run);
    runs.unshift(saved);
    if (!store.set(KEYS.runs, runs)) { runs.shift(); saved = null; }
  }
  run = null; store.del(KEYS.active); keepAwake(false);
  liveMap.clear(); setButtons(); renderLive(); renderHistory();
  if (saved) { toast('기록을 저장했습니다.'); openDetail(saved.id); }
}

// 저장용 기록 만들기: 좌표를 구간별로 나누고, 경로 단순화로 용량을 줄임
function buildRecord(r) {
  const segs = []; let cur = null;
  r.points.forEach((p, i) => {
    if (i === 0 || p.brk) { cur = []; segs.push(cur); }
    cur.push([+p.lat.toFixed(6), +p.lng.toFixed(6), Math.round(p.e / 100) / 10, Math.round((p.t - r.startedAt) / 1000)]);
  });
  return {
    id: r.id, start: r.startedAt, end: Date.now(), duration: r.elapsedMs,
    distance: Math.round(r.distance), kcal: kcalOf(r.distance), splits: r.splits,
    segs: segs.map(s => simplify(s, 2)),
  };
}

// 더글라스-포커 알고리즘: 직선에서 tol(m) 이내로 벗어난 중간 점을 제거
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const lat0 = pts[0][0] * toRad, k = 6371000 * toRad;
  const xy = pts.map(p => [p[1] * k * Math.cos(lat0), p[0] * k]);
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let maxD = 0, idx = -1;
    const [ax, ay] = xy[a], [bx, by] = xy[b], dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * xy[i][0] - dx * xy[i][1] + bx * ay - by * ax) / len;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// 앱을 다시 열었을 때 진행 중이던 기록 복구
(function restore() {
  const saved = store.get(KEYS.active, null);
  if (!saved) return;
  run = saved;
  run.elapsedMs = saved.elapsedSnapshot ?? saved.elapsedMs;
  run.status = 'paused'; run.needBreak = true;
  toast('진행 중이던 러닝을 불러왔습니다. 재개 또는 종료를 눌러주세요.');
})();

// =========================================================
// 기록 화면 (일별 정리)
// =========================================================
function renderHistory() {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7)).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const sum = list => [list.reduce((a, r) => a + r.distance, 0), list.length];
  const put = (id, [d, n]) => { $('#sum-' + id).textContent = fmtKm(d) + ' km'; $('#sum-' + id + '-n').textContent = n + '회'; };
  put('week', sum(runs.filter(r => r.start >= monday)));
  put('month', sum(runs.filter(r => r.start >= monthStart)));
  put('all', sum(runs));

  // 최근 7일 막대그래프
  const days = [...Array(7)].map((_, i) => dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i)));
  const perDay = Object.fromEntries(days.map(k => [k, 0]));
  runs.forEach(r => { const k = dateKey(r.start); if (k in perDay) perDay[k] += r.distance; });
  const max = Math.max(1000, ...Object.values(perDay));
  $('#chart7').innerHTML = days.map((k, i) => {
    const v = perDay[k], dt = new Date(k + 'T00:00');
    return `<div class="col"><span class="v">${v ? (v / 1000).toFixed(1) : ''}</span>
      <div class="bar ${v ? '' : 'zero'}" style="height:${Math.max(2, (v / max) * 80)}%"></div>
      <span class="${i === 6 ? 'today' : ''}">${i === 6 ? '오늘' : WEEK[dt.getDay()]}</span></div>`;
  }).join('');

  // 날짜별 묶음
  if (!runs.length) { $('#daily-list').innerHTML = '<div class="empty">아직 기록이 없습니다.<br>달리기 탭에서 시작을 눌러보세요.</div>'; return; }
  const groups = new Map();
  runs.forEach(r => { const k = dateKey(r.start); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  $('#daily-list').innerHTML = [...groups.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([k, list]) => {
    const d = list.reduce((a, r) => a + r.distance, 0), t = list.reduce((a, r) => a + r.duration, 0);
    return `<div class="day">
      <div class="day-head"><b>${dayLabel(k)}</b><span>${fmtKm(d)} km · ${fmtTime(t)} · ${list.length}회</span></div>
      ${list.sort((a, b) => b.start - a.start).map(r => `
        <button class="run-item" data-id="${r.id}">
          <div><b>${fmtKm(r.distance)} km</b><small>${clockLabel(r.start)} 시작</small></div>
          <div class="r">${fmtTime(r.duration)}<small>${fmtPace(r.distance ? r.duration / 1000 / (r.distance / 1000) : NaN)} /km</small></div>
        </button>`).join('')}
    </div>`;
  }).join('');
}
$('#daily-list').addEventListener('click', e => {
  const b = e.target.closest('.run-item'); if (b) openDetail(+b.dataset.id);
});

// ---------- 기록 상세 (페이스별 색상 경로) ----------
let detailMap = null, detailId = null;
const PACE_COLORS = ['#22c55e', '#a3e635', '#facc15', '#fb923c', '#ef4444'];

function openDetail(id) {
  const r = runs.find(x => x.id === id); if (!r) return;
  detailId = id;
  $('#modal').classList.remove('hidden');
  const avg = r.distance ? r.duration / 1000 / (r.distance / 1000) : NaN;
  $('#d-title').textContent = `${dayLabel(dateKey(r.start))} 러닝`;
  $('#d-sub').textContent = `${clockLabel(r.start)} ~ ${clockLabel(r.end)}`;
  $('#d-dist').textContent = fmtKm(r.distance) + ' km';
  $('#d-time').textContent = fmtTime(r.duration);
  $('#d-pace').textContent = fmtPace(avg);
  $('#d-kcal').textContent = r.kcal;
  $('#d-speed').textContent = r.duration ? (r.distance / 1000 / (r.duration / 3600000)).toFixed(1) : '0.0';
  const best = r.splits.length ? Math.min(...r.splits) : NaN;
  $('#d-best').textContent = fmtPace(best / 1000);
  const worst = r.splits.length ? Math.max(...r.splits) : 1;
  $('#d-splits').innerHTML = r.splits.length
    ? r.splits.map((ms, i) => `<tr><td>${i + 1} km</td><td>${fmtPace(ms / 1000)}</td>
        <td><div class="sbar ${ms === best ? 'best' : ''}" style="width:${Math.max(8, (best / ms) * 100)}%"></div></td></tr>`).join('')
    : '<tr><td colspan="3">1km 이상 달리면 구간 기록이 표시됩니다.</td></tr>';

  if (!detailMap) detailMap = new MapView($('#map-detail'));
  detailMap.ready.then(() => requestAnimationFrame(() => { detailMap.refresh(); drawRun(detailMap, r); }));
}

function drawRun(mv, r) {
  mv.clear();
  const all = r.segs.flat(); if (!all.length || !mv.map) return;
  const avgSpeed = r.distance / Math.max(1, r.duration / 1000);
  for (const seg of r.segs) {
    let line = null, bucket = -1;
    for (let i = 1; i < seg.length; i++) {
      const a = seg[i - 1], b = seg[i];
      const sp = dist({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] }) / Math.max(0.5, b[2] - a[2]);
      const ratio = sp / avgSpeed;
      const k = ratio >= 1.1 ? 0 : ratio >= 1.03 ? 1 : ratio >= 0.97 ? 2 : ratio >= 0.9 ? 3 : 4;
      if (k !== bucket) { line = mv.newLine(PACE_COLORS[k], 6); mv.addPoint(line, a[0], a[1]); bucket = k; }
      mv.addPoint(line, b[0], b[1]);
    }
  }
  mv.marker(all[0][0], all[0][1], '#16a34a', 'S');
  const e = all[all.length - 1]; mv.marker(e[0], e[1], '#dc2626', 'F');
  mv.fit(all);
}

$('#d-close').onclick = () => $('#modal').classList.add('hidden');
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') $('#modal').classList.add('hidden'); });
$('#d-del').onclick = () => {
  if (!confirm('이 기록을 삭제할까요?')) return;
  runs = runs.filter(r => r.id !== detailId); store.set(KEYS.runs, runs);
  $('#modal').classList.add('hidden'); renderHistory(); toast('삭제했습니다.');
};
$('#d-gpx').onclick = () => {
  const r = runs.find(x => x.id === detailId); if (!r) return;
  const trk = r.segs.map(seg => '<trkseg>' + seg.map(p =>
    `<trkpt lat="${p[0]}" lon="${p[1]}"><time>${new Date(r.start + p[3] * 1000).toISOString()}</time></trkpt>`).join('') + '</trkseg>').join('');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="RunTracker" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><time>${new Date(r.start).toISOString()}</time></metadata>
<trk><name>Run ${dateKey(r.start)}</name><type>running</type>${trk}</trk></gpx>`;
  download(`run-${dateKey(r.start)}-${pad(new Date(r.start).getHours())}${pad(new Date(r.start).getMinutes())}.gpx`, gpx, 'application/gpx+xml');
};

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// =========================================================
// 설정
// =========================================================
function fillSettings() {
  $('#set-key').value = settings.gmapsKey; $('#set-weight').value = settings.weight;
  $('#set-acc').value = settings.maxAccuracy; $('#set-voice').checked = settings.voice;
  let bytes = 0; try { bytes = (localStorage.getItem(KEYS.runs) || '').length * 2; } catch { /* 무시 */ }
  $('#storage-info').textContent = `저장된 기록 ${runs.length}개 · 약 ${(bytes / 1024).toFixed(0)}KB 사용 (브라우저 저장 한도 약 5MB). 기록은 이 기기 브라우저에만 저장되므로 가끔 백업해두세요.`;
}
$('#btn-save-settings').onclick = () => {
  const keyChanged = $('#set-key').value.trim() !== settings.gmapsKey;
  settings = {
    gmapsKey: $('#set-key').value.trim(),
    weight: Math.min(200, Math.max(20, +$('#set-weight').value || 65)),
    maxAccuracy: Math.min(100, Math.max(10, +$('#set-acc').value || 35)),
    voice: $('#set-voice').checked,
  };
  store.set(KEYS.settings, settings); fillSettings();
  if (keyChanged) {
    if (run) { saveActive(); toast('저장했습니다. 지도 변경은 러닝 종료 후 앱을 다시 열면 적용됩니다.'); }
    else if (confirm('지도 설정을 적용하려면 앱을 다시 불러와야 합니다. 지금 새로고침할까요?')) location.reload();
  } else toast('설정을 저장했습니다.');
};
$('#btn-export').onclick = () => download(`run-backup-${dateKey(Date.now())}.json`, JSON.stringify({ app: 'run-tracker', version: 1, runs }), 'application/json');
$('#file-import').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const list = Array.isArray(data) ? data : data.runs;
    if (!Array.isArray(list)) throw new Error();
    const ids = new Set(runs.map(r => r.id));
    const add = list.filter(r => r && r.id && r.start && Array.isArray(r.segs) && !ids.has(r.id));
    runs = [...runs, ...add].sort((a, b) => b.start - a.start);
    store.set(KEYS.runs, runs); renderHistory(); fillSettings();
    toast(`${add.length}개의 기록을 불러왔습니다.`);
  } catch { toast('올바른 백업 파일이 아닙니다.'); }
  e.target.value = '';
};
$('#btn-wipe').onclick = () => {
  if (!confirm('모든 러닝 기록을 삭제합니다. 되돌릴 수 없습니다. 계속할까요?')) return;
  runs = []; store.set(KEYS.runs, runs); renderHistory(); fillSettings(); toast('모든 기록을 삭제했습니다.');
};

// =========================================================
// 탭 전환 · 시작
// =========================================================
document.querySelectorAll('.tabbar button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tabbar button').forEach(x => x.classList.toggle('active', x === b));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === b.dataset.view));
  if (b.dataset.view === 'view-history') renderHistory();
  if (b.dataset.view === 'view-settings') fillSettings();
  if (b.dataset.view === 'view-run') requestAnimationFrame(() => liveMap.refresh());
});

setButtons(); renderLive(); renderHistory(); fillSettings();
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
