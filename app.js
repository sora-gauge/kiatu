'use strict';

const PLACE_KEY = 'kiatu_place';
const DATA_KEY = 'kiatu_data8'; // 中身を変えた時に名前を変える（7日ぶん→天気も）
const LOG_KEY = 'kiatu_logs';
const REFRESH_MS = 30 * 60 * 1000;
const HOUR = 3600 * 1000;

// めまいの目安＝3時間・6時間でどれだけ動いたか（hPa）。
// 毎日決まって起きる上下（朝に高く・昼すぎに低い）は天気の変化ではないので、PROF を引いてから比べる。
const LEVELS = [
  { name: '大丈夫' },
  { name: '注意', drop3: 2.5, drop6: 4 },
  { name: '警戒', drop3: 4, drop6: 6 },
];
// 時刻（0〜23時）ごとの毎日の上下（東京・札幌・福岡の 2026年9〜11月の平均・hPa）
// これを引くと、注意が出る日＝秋 約1〜3割・夏 約1割（5か所×66〜92日で数えた。引かないと東京は7割の日に昼すぎ注意が出た）
const PROF = [0.19, 0.1, -0.04, -0.15, -0.18, -0.09, 0.07, 0.39, 0.61, 0.81, 0.64, 0.41, -0.2, -0.84, -1.07, -1.0, -0.8, -0.62, -0.29, 0.14, 0.38, 0.5, 0.42, 0.37];
// グラフのうすい色＝1013（ふだんの平均）より下は「低め」・1000より下は「低い」
const LOW_ZONES = [
  { v: 1013, name: '低め', fill: 'rgba(96,130,255,.10)', line: 'rgba(140,170,255,.6)', text: '#a9bcff' },
  { v: 1000, name: '低い', fill: 'rgba(150,100,255,.18)', line: 'rgba(190,155,255,.75)', text: '#c9b0ff' },
];
const DAY_LINE = '#b79cff'; // グラフの日の変わり目（0時）の線と日付の札
const MARK = ['🟢', '🟡', '🔴'];
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

const $ = (id) => document.getElementById(id);
let series = null;      // { t, p, lv, runs, nowIdx, fetchedAt }
let mainPick = null;    // { type:'period', s, e, peak } | { type:'point', i }
let scrolledOnce = false;

function loadJSON(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function saveJSON(key, v) { localStorage.setItem(key, JSON.stringify(v)); }
function round1(x) { return Math.round(x * 10) / 10; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function signed(x) { return (x >= 0 ? '+' : '') + x.toFixed(1); }

// ---------- 日付・時間の書き方 ----------
function dayLabel(ms) { const d = new Date(ms); return `${d.getMonth() + 1}月${d.getDate()}日(${WEEK[d.getDay()]})`; }
function hm(ms) { const d = new Date(ms); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; }
function hourOf(ms) { return new Date(ms).getHours(); }
function sameDay(a, b) { return new Date(a).toDateString() === new Date(b).toDateString(); }
function startOfDay(ms) { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
function dateStr(ms) { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function toInput(ms) { return `${dateStr(ms)}T${String(new Date(ms).getHours()).padStart(2, '0')}:${String(new Date(ms).getMinutes()).padStart(2, '0')}`; }
// 「12月3日(水) 14時〜20時ごろ」（日をまたぐ時は終わりにも日付）
function rangeText(startMs, endMs) {
  const a = `${dayLabel(startMs)} ${hourOf(startMs)}時`;
  if (startMs === endMs) return `${a}ごろ`;
  const b = sameDay(startMs, endMs) ? `${hourOf(endMs)}時` : `${dayLabel(endMs)} ${hourOf(endMs)}時`;
  return `${a}〜${b}ごろ`;
}
// 小さな欄用「12/3(木) 5〜22時」（日をまたぐ時「12/6(日) 22時〜7日 4時」）
function shortRange(startMs, endMs) {
  const a = new Date(startMs), b = new Date(endMs);
  const day = `${a.getMonth() + 1}/${a.getDate()}(${WEEK[a.getDay()]})`;
  if (startMs === endMs) return `${day} ${a.getHours()}時ごろ`;
  return sameDay(startMs, endMs)
    ? `${day} ${a.getHours()}〜${b.getHours()}時`
    : `${day} ${a.getHours()}時〜${b.getDate()}日 ${b.getHours()}時`;
}
// 3時間の変化：raw＝本当の差（画面に出す数）・adj＝毎日の上下を引いた差（「急に」の判定）
function change3(t, p, i) {
  if (i < 3 || p[i] == null || p[i - 3] == null) return null;
  return { raw: p[i] - p[i - 3], adj: (p[i] - PROF[hourOf(t[i])]) - (p[i - 3] - PROF[hourOf(t[i - 3])]) };
}
function trendWord(c) {
  if (!c) return '';
  if (c.adj <= -LEVELS[1].drop3) return '急に下がっていた';
  if (c.adj >= LEVELS[1].drop3) return '急に上がっていた';
  if (c.raw <= -0.5) return '下がっていた';
  if (c.raw >= 0.5) return '上がっていた';
  return 'ほぼ変わらず';
}

// ---------- 計算 ----------
function adjOf(t, p) { return p.map((v, i) => (v == null ? null : v - PROF[hourOf(t[i])])); }

// dir＝-1 下がる／+1 上がる
function levelAt(a, i, dir) {
  const ch = (h) => (i - h >= 0 && a[i - h] != null && a[i] != null) ? (a[i] - a[i - h]) * dir : 0;
  const c3 = ch(3), c6 = ch(6);
  for (let lv = LEVELS.length - 1; lv > 0; lv--) {
    if (c3 >= LEVELS[lv].drop3 || c6 >= LEVELS[lv].drop6) return lv;
  }
  return 0;
}

// 気圧が急に動いた時間のまとまり＝始まりは動き出した時・終わりは動き終わった時
// （気圧のタブの「注意・警戒」もカレンダーの「急に下がった」も、この同じ決まりで時間を出す）
function runsOf(t, p, dir) {
  const a = adjOf(t, p);
  const pick = (from, to, want) => {
    let k = from;
    for (let j = from; j <= to; j++) if (a[j] != null && (a[k] == null || (a[j] - a[k]) * want > 0)) k = j;
    return k;
  };
  const out = [];
  for (let i = 0; i < a.length; i++) {
    let lv = levelAt(a, i, dir);
    if (!lv) continue;
    let e = i, peak = lv;
    while (e + 1 < a.length && (lv = levelAt(a, e + 1, dir)) > 0) { e++; peak = Math.max(peak, lv); }
    const s = pick(Math.max(0, i - 6), i, -dir);
    const end = pick(i, e, dir);
    const last = out[out.length - 1];
    if (last && s <= last.e) { last.e = Math.max(last.e, end); last.peak = Math.max(last.peak, peak); } else out.push({ s, e: end, peak });
    i = e;
  }
  for (const r of out) {
    r.start = t[r.s]; r.end = t[r.e]; r.dir = dir;
    r.amount = Math.abs((p[r.e] ?? 0) - (p[r.s] ?? 0));
  }
  return out;
}
// 時間ごとの色（まとまりの時間を、そのまとまりのいちばん高いレベルで塗る）
function bandOf(n, runs) {
  const lv = new Array(n).fill(0);
  for (const r of runs) for (let i = Math.max(0, r.s); i <= Math.min(n - 1, r.e); i++) lv[i] = Math.max(lv[i], r.peak);
  return lv;
}
// 一部を切り出した時に、まとまりの位置もずらす
function shiftRuns(runs, s0, n) {
  return runs.filter((r) => r.e >= s0 && r.s < s0 + n).map((r) => ({ ...r, s: Math.max(0, r.s - s0), e: Math.min(n - 1, r.e - s0) }));
}

// ---------- 場所 ----------
function showSetup(show) {
  $('setup').classList.toggle('hidden', !show);
  if (show) { $('results').innerHTML = ''; $('setupMsg').textContent = ''; showTab('kiatu'); }
}
function setPlace(place) {
  saveJSON(PLACE_KEY, place);
  localStorage.removeItem(DATA_KEY);
  showSetup(false);
  scrolledOnce = false;
  refresh(true);
}
$('placeBtn').addEventListener('click', () => showSetup($('setup').classList.contains('hidden')));
$('geoBtn').addEventListener('click', () => {
  if (!navigator.geolocation) { $('setupMsg').textContent = 'この端末では位置情報が使えません。名前で探してください。'; return; }
  $('setupMsg').textContent = '場所を調べています…';
  navigator.geolocation.getCurrentPosition(
    (pos) => setPlace({ name: '今いる場所の近く', lat: round1(pos.coords.latitude), lon: round1(pos.coords.longitude) }),
    () => { $('setupMsg').textContent = '位置情報が使えませんでした。名前で探してください。'; },
    { timeout: 15000, maximumAge: 10 * 60 * 1000 }
  );
});
$('searchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('searchInput').value.trim();
  if (!q) return;
  $('setupMsg').textContent = '探しています…';
  $('results').innerHTML = '';
  try {
    const r = await fetch('https://geocoding-api.open-meteo.com/v1/search?count=8&language=ja&format=json&name=' + encodeURIComponent(q));
    const list = (await r.json()).results || [];
    $('setupMsg').textContent = list.length ? '当てはまる所を押してください' : '見つかりませんでした。別の書き方で試してください。';
    for (const it of list) {
      const li = document.createElement('li');
      li.textContent = [it.name, it.admin1, it.country].filter(Boolean).join('・');
      li.addEventListener('click', () => setPlace({ name: it.name, lat: round1(it.latitude), lon: round1(it.longitude) }));
      $('results').appendChild(li);
    }
  } catch {
    $('setupMsg').textContent = 'つながりませんでした。電波を確かめてください。';
  }
});

// ---------- 気圧のデータ ----------
// 12秒で返事が無ければあきらめる（「調べています…」のまま止まらないように）
async function getJSON(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}
async function fetchPressure(place) {
  const d = await getJSON('https://api.open-meteo.com/v1/forecast'
    + `?latitude=${place.lat}&longitude=${place.lon}`
    + '&hourly=pressure_msl&past_days=1&forecast_days=7&timezone=auto&timeformat=unixtime'
    + '&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&wind_speed_unit=ms');
  return {
    fetchedAt: Date.now(), t: d.hourly.time.map((s) => s * 1000), p: d.hourly.pressure_msl,
    cur: d.current || null,
    daily: d.daily ? { ...d.daily, time: d.daily.time.map((s) => s * 1000) } : null,
  };
}
function build(data) {
  const now = Date.now();
  let nowIdx = 0;
  for (let i = 0; i < data.t.length; i++) if (data.t[i] <= now) nowIdx = i;
  const runs = runsOf(data.t, data.p, -1);
  return { t: data.t, p: data.p, runs, lv: bandOf(data.p.length, runs), nowIdx, fetchedAt: data.fetchedAt, cur: data.cur, daily: data.daily };
}

// ある日の気圧（前の日もいっしょに取る＝朝の変化も分かるように）
// 返す物：{ t, p, s0 }＝ s0 からがその日の24時間
async function getDay(dayMs, lat, lon) {
  const place = loadJSON(PLACE_KEY);
  const same = place && lat === place.lat && lon === place.lon;
  if (same && series && dayMs >= series.t[0] + 6 * HOUR) {
    const s = series.t.findIndex((x) => x >= dayMs);
    if (s >= 0) {
      const from = Math.max(0, s - 24);
      const end = series.t.findIndex((x) => x >= dayMs + 24 * HOUR);
      const to = end < 0 ? series.t.length : end;
      return { t: series.t.slice(from, to), p: series.p.slice(from, to), s0: s - from };
    }
  }
  const key = `kiatu_day_${lat}_${lon}_${dateStr(dayMs)}`;
  let data = loadJSON(key);
  if (!data) {
    // 約85日前まで＝いつもの窓口（今の気圧と同じ所）・それより前か、取れなかった時＝過去用の窓口
    const q = `?latitude=${lat}&longitude=${lon}&hourly=pressure_msl&timezone=auto&timeformat=unixtime`
      + `&start_date=${dateStr(dayMs - 24 * HOUR)}&end_date=${dateStr(dayMs)}`;
    const hosts = ['https://historical-forecast-api.open-meteo.com/v1/forecast'];
    if (Date.now() - dayMs < 85 * 24 * HOUR) hosts.unshift('https://api.open-meteo.com/v1/forecast');
    for (const h of hosts) {
      try {
        const d = await getJSON(h + q);
        const got = { t: d.hourly.time.map((s) => s * 1000), p: d.hourly.pressure_msl };
        if (got.p.some((v) => v != null)) { data = got; break; }
      } catch { /* 次の窓口へ */ }
    }
    if (!data) throw new Error('no data');
    const done = data.p.every((v) => v != null) && dayMs + 24 * HOUR < startOfDay(Date.now()) - 24 * HOUR;
    if (done) saveJSON(key, data);
  }
  const s0 = Math.max(0, data.t.findIndex((x) => x >= dayMs));
  return { t: data.t, p: data.p, s0 };
}

async function pressureAt(ms, lat, lon) {
  const d = await getDay(startOfDay(ms), lat, lon);
  let i = d.t.findIndex((x) => x > ms + HOUR / 2) - 1;
  if (i < 0) i = d.t.length - 1;
  if (d.p[i] == null) return null;
  return { p: d.p[i], c: change3(d.t, d.p, i) };
}
function pressureLine(r) {
  return `${r.p.toFixed(1)} hPa` + (r.c ? `（3時間で ${signed(r.c.raw)}・${trendWord(r.c)}）` : '');
}

async function refresh(force) {
  const place = loadJSON(PLACE_KEY);
  if (!place) { showSetup(true); $('placeBtn').textContent = '場所を決める'; return; }
  $('placeBtn').textContent = '📍 ' + place.name;
  const cached = loadJSON(DATA_KEY);
  if (cached) { series = build(cached); renderKiatu(); }
  if (!force && cached && Date.now() - cached.fetchedAt < REFRESH_MS) return;
  try {
    const data = await fetchPressure(place);
    saveJSON(DATA_KEY, data);
    series = build(data);
    renderKiatu();
  } catch {
    $('updated').textContent = cached ? 'つながらないので、前に読んだデータを出しています' : 'つながりませんでした。電波を確かめてください。';
  }
}

// ---------- 気圧のタブ ----------
function renderKiatu() {
  const { p, lv, nowIdx, t } = series;
  for (const id of ['now', 'graph']) $(id).classList.remove('hidden');

  $('nowP').textContent = p[nowIdx].toFixed(1);
  const d3 = nowIdx >= 3 ? p[nowIdx] - p[nowIdx - 3] : 0;
  const arrow = d3 <= -0.5 ? '↘ 下がり中' : d3 >= 0.5 ? '↗ 上がり中' : '→ ほぼ同じ';
  $('nowTrend').innerHTML = `${arrow}<br>3時間で ${signed(d3)}`;

  let cur = 0;
  for (let i = nowIdx; i <= Math.min(nowIdx + 3, lv.length - 1); i++) cur = Math.max(cur, lv[i]);
  $('levelBox').className = 'level lv' + cur;
  $('levelMark').textContent = MARK[cur];
  $('levelText').textContent = LEVELS[cur].name;

  // 右の列＝近いうちの注意・警戒を上下2つ（さわるとグラフのその所を出す）
  const box = $('periods');
  box.innerHTML = '';
  const list = series.runs.filter((r) => r.e >= nowIdx);
  if (!list.length) box.innerHTML = '<div class="miniCalm">🟢 7日先まで<br>大きく下がる時間は<br>ありません</div>';
  for (const pr of list.slice(0, 2)) {
    const b = document.createElement('button');
    b.className = 'mini lv' + pr.peak;
    const nowIn = pr.s <= nowIdx && nowIdx <= pr.e;
    b.innerHTML = `<div class="mb">${MARK[pr.peak]} ${LEVELS[pr.peak].name}${nowIn ? '（今）' : ''}</div>`
      + `<div class="mt">${shortRange(pr.start, pr.end)}</div>`;
    b.addEventListener('click', () => { pickPeriod(pr, true); $('graph').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    box.appendChild(b);
  }
  if (list.length > 2) {
    const more = document.createElement('div');
    more.className = 'more muted';
    more.style.fontSize = '.72rem';
    more.textContent = `ほか${list.length - 2}件は下のグラフで`;
    box.appendChild(more);
  }

  renderWeather();
  $('updated').textContent = ''; // ふだんは何も出さない（つながらない時だけ知らせる）
  drawMain();
}

// ---------- 天気 ----------
// 天気の番号（WMO）→ マークと名前
function wxOf(code) {
  if (code === 0) return ['☀️', '晴れ'];
  if (code === 1) return ['🌤️', '晴れ'];
  if (code === 2) return ['⛅', '晴れ時々くもり'];
  if (code === 3) return ['☁️', 'くもり'];
  if (code === 45 || code === 48) return ['🌫️', '霧'];
  if (code >= 51 && code <= 57) return ['🌦️', '霧雨'];
  if (code >= 61 && code <= 67) return ['🌧️', '雨'];
  if (code >= 71 && code <= 77) return ['🌨️', '雪'];
  if (code >= 80 && code <= 82) return ['🌦️', 'にわか雨'];
  if (code >= 85 && code <= 86) return ['🌨️', 'にわか雪'];
  if (code >= 95) return ['⛈️', '雷雨'];
  return ['🌡️', '—'];
}
// 寒暖差の注意＝前の日と最高か最低が5℃以上ちがう／1日の中で10℃以上ちがう
const KANDAN_PREV = 5, KANDAN_DAY = 10;
function kandanOf(dl, k) {
  const mx = dl.temperature_2m_max, mn = dl.temperature_2m_min;
  if (mx[k] == null || mn[k] == null) return null;
  const why = [];
  if (k > 0 && mx[k - 1] != null) {
    const dMax = mx[k] - mx[k - 1], dMin = mn[k] - mn[k - 1];
    const big = Math.abs(dMax) >= Math.abs(dMin) ? ['最高', dMax] : ['最低', dMin];
    if (Math.abs(big[1]) >= KANDAN_PREV) why.push(`前の日より${big[0]}が${big[1] > 0 ? '+' : ''}${Math.round(big[1])}℃`);
  }
  if (mx[k] - mn[k] >= KANDAN_DAY) why.push(`1日の差${Math.round(mx[k] - mn[k])}℃`);
  return why.length ? why.join('・') : null;
}
function renderWeather() {
  const cur = series.cur, dl = series.daily;
  if (!cur || !dl) { $('wxWeek').classList.add('hidden'); return; }
  const today = startOfDay(Date.now());
  const ti = dl.time.findIndex((x) => sameDay(x, today));
  const [icon, name] = wxOf(cur.weather_code);
  const r = (v) => (v == null ? '-' : Math.round(v));
  // 今の様子だけ（最高・最低・雨は下の「今日」のマスにあるので出さない）
  $('wxNow').innerHTML = `<span class="label">今</span><span class="wxBig">${icon} ${name} <b>${cur.temperature_2m.toFixed(1)}℃</b></span>`
    + `<span>💧 湿度 ${r(cur.relative_humidity_2m)}%</span><span>🍃 風 ${cur.wind_speed_10m.toFixed(1)}m/s</span>`;
  // マスの下の欄＝さわった日のくわしい天気（はじめは今日）
  const note = (k) => {
    const kdk = kandanOf(dl, k);
    $('wxNote').innerHTML = `${k === ti ? '今日' : dayLabel(dl.time[k])}：${wxOf(dl.weather_code[k])[1]}・最高${r(dl.temperature_2m_max[k])}℃ 最低${r(dl.temperature_2m_min[k])}℃・雨${r(dl.precipitation_probability_max[k])}%`
      + (kdk ? `<div class="kandan">🌡️ 寒暖差 注意：${kdk}</div>` : '');
  };

  // 7日の天気の列
  const row = $('wxDays');
  row.innerHTML = '';
  for (let k = Math.max(0, ti); k < dl.time.length; k++) {
    const [ic] = wxOf(dl.weather_code[k]);
    const d = new Date(dl.time[k]);
    const wd = d.getDay();
    const kdk = kandanOf(dl, k);
    const cell = document.createElement('div');
    cell.className = 'wxDay' + (k === ti ? ' wxToday' : '');
    cell.innerHTML = `<div class="wd${wd === 0 ? ' sun' : wd === 6 ? ' sat' : ''}">${k === ti ? '今日' : `${d.getDate()}(${WEEK[wd]})`}</div>`
      + `<div class="ic">${ic}</div>`
      + `<div class="tmax">${r(dl.temperature_2m_max[k])}°</div><div class="tmin">${r(dl.temperature_2m_min[k])}°</div>`
      + `<div class="pp">☔${r(dl.precipitation_probability_max[k])}%</div>`
      + `<div class="kd">${kdk ? '🌡️寒暖差' : ''}</div>`;
    if (kdk) cell.title = kdk;
    cell.addEventListener('click', () => note(k));
    row.appendChild(cell);
  }
  note(Math.max(0, ti));
  $('wxWeek').classList.remove('hidden');
}

// グラフに出す記録の点（めまい＝ピンク・頭痛＝オレンジ）
function dizzyMarks(t0, t1) {
  const out = [];
  for (const e of loadLogs()) {
    if (e.ts < t0 || e.ts > t1) continue;
    if (e.dizzy) out.push({ ms: e.ts, color: '#ff4d8d' });
    if (e.headache) out.push({ ms: e.ts, color: '#ff9a3c' });
  }
  return out;
}

// グラフの見かた：day＝今日の24時間が画面の幅いっぱい（横に動かすと きのう〜7日先）／all＝きのう〜7日先を1画面にまとめて
let chartView = localStorage.getItem('kiatu_view') === 'all' ? 'all' : 'day';

function todayIdx() { return Math.max(0, series.t.findIndex((x) => x >= startOfDay(Date.now()))); }
function setView(v) {
  chartView = v;
  localStorage.setItem('kiatu_view', v);
  for (const b of document.querySelectorAll('.viewTabs button')) b.classList.toggle('on', b.dataset.view === v);
  scrolledOnce = false;
  drawMain();
}
for (const b of document.querySelectorAll('.viewTabs button')) b.addEventListener('click', () => setView(b.dataset.view));

function drawMain() {
  if (!series || $('tab-kiatu').classList.contains('hidden')) return;
  for (const b of document.querySelectorAll('.viewTabs button')) b.classList.toggle('on', b.dataset.view === chartView);
  const n = series.t.length;
  const cv = $('chart');
  const sc = $('chartScroll');
  const day = chartView === 'day';
  const ti = todayIdx();
  // 今日＝24時間が見えている幅にちょうど入る細かさ（左右のすき間 6＋12 を引く）
  const px = day ? Math.max(4, ((sc.clientWidth || 320) - 18) / 24) : null;
  if (!day) cv.style.width = '100%';
  $('viewNote').textContent = day ? '横に動かすと きのう〜7日先' : '';
  $('viewNote').classList.toggle('hidden', !day);
  drawChart(cv, series, {
    nowIdx: series.nowIdx, pick: mainPick, px, axisCv: $('axis'), runs: series.runs,
    marks: dizzyMarks(series.t[0], series.t[n - 1] + HOUR),
  });
  if (!day) sc.scrollLeft = 0;
  else if (!scrolledOnce) {
    sc.scrollLeft = Math.max(0, cv._g.x(ti) - cv._g.L);
    scrolledOnce = true;
  }
}

function pickPeriod(pr, scroll) {
  mainPick = { type: 'period', s: pr.s, e: pr.e, peak: pr.peak };
  $('pick').innerHTML = `<span class="badge lv${pr.peak}">${MARK[pr.peak]} ${LEVELS[pr.peak].name}</span>`
    + `<span><b>${rangeText(pr.start, pr.end)}</b><br>約${pr.amount.toFixed(1)}hPa 下がる（約${Math.max(1, pr.e - pr.s)}時間かけて）</span>`;
  drawMain();
  // 今日をアップの見かたなら、その所まで横に動かす
  if (scroll && chartView === 'day') {
    const sc = $('chartScroll');
    sc.scrollLeft = Math.max(0, $('chart')._g.x(pr.s) - sc.clientWidth * 0.2);
  }
}

$('chart').addEventListener('click', (e) => {
  if (!series) return;
  const i = indexAt($('chart'), e);
  const pr = series.runs.find((x) => x.s <= i && i <= x.e);
  if (pr) { pickPeriod(pr, false); return; }
  mainPick = { type: 'point', i };
  $('pick').innerHTML = pointText(series, i);
  drawMain();
});

function pointText(d, i) {
  const v = d.p[i];
  if (v == null) return 'この時間のデータはありません';
  const c = change3(d.t, d.p, i);
  return `<span><b>${dayLabel(d.t[i])} ${hourOf(d.t[i])}時　${v.toFixed(1)} hPa</b>`
    + (c ? `<br>3時間で ${signed(c.raw)} hPa（${trendWord(c)}）` : '') + '</span>';
}

// ---------- グラフを描く（気圧のタブとカレンダーで共通） ----------
function drawChart(cv, d, o) {
  const dpr = window.devicePixelRatio || 1;
  const { t, p, lv } = d;
  const n = p.length;
  const H = cv.clientHeight || 240;
  const L = o.axisCv ? 6 : 38, R = 12, T = 24, B = 40;
  let W;
  if (o.px) { W = L + R + (n - 1) * o.px; cv.style.width = W + 'px'; } else W = cv.clientWidth || 360;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const vals = p.filter((v) => v != null);
  if (!vals.length) { g.fillStyle = '#93a0b8'; g.fillText('データがありません', 10, H / 2); return; }
  let lo = Math.floor(Math.min(...vals) / 2) * 2 - 2, hi = Math.ceil(Math.max(...vals) / 2) * 2 + 2;
  // 1013 の線が少し上にはみ出すだけなら、見えるように下を広げる
  if (lo >= LOW_ZONES[0].v && lo - LOW_ZONES[0].v <= 6) lo = LOW_ZONES[0].v - 2;
  const step = (W - L - R) / Math.max(1, n - 1);
  const x = (i) => L + step * i;
  const y = (v) => T + (H - T - B) * (hi - v) / (hi - lo);
  cv._g = { x, L, step, n };
  g.font = '11px system-ui, sans-serif';

  // 低い気圧の場所にうすい色（下ほど濃い）
  const clampY = (v) => Math.max(T, Math.min(H - B, y(v)));
  for (const z of LOW_ZONES) {
    if (z.v <= lo) continue;
    g.fillStyle = z.fill;
    g.fillRect(L, clampY(z.v), W - L - R, H - B - clampY(z.v));
  }

  // 注意・警戒の色と、その上に「警戒 14〜20時」の札
  const band = ['', 'rgba(224,165,38,.32)', 'rgba(229,72,77,.40)'];
  for (let i = 0; i < n; i++) {
    if (!lv[i]) continue;
    g.fillStyle = band[lv[i]];
    g.fillRect(x(i) - step / 2, T, step, H - T - B);
  }
  for (const pr of o.runs || []) {
    g.fillStyle = pr.peak === 2 ? '#ff6b70' : '#f3c04d';
    g.font = 'bold 11px system-ui, sans-serif';
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    // まとめて見る時は幅が狭いので名前だけ（時間はさわると上に出る）
    const txt = step < 4 ? LEVELS[pr.peak].name : `${LEVELS[pr.peak].name} ${hourOf(pr.start)}〜${hourOf(pr.end)}時`;
    g.fillText(txt, Math.max(L, x(pr.s) - step / 2), T - 7);
    g.font = '11px system-ui, sans-serif';
  }
  if (o.pick && o.pick.type === 'period') {
    g.strokeStyle = '#ffffff'; g.lineWidth = 2;
    g.strokeRect(x(o.pick.s) - step / 2, T, (o.pick.e - o.pick.s + 1) * step, H - T - B);
  }

  // 横の目盛り
  const gap = (hi - lo) > 24 ? 8 : 4;
  g.strokeStyle = 'rgba(255,255,255,.07)'; g.lineWidth = 1;
  for (let v = Math.ceil(lo / gap) * gap; v <= hi; v += gap) {
    g.beginPath(); g.moveTo(L, y(v)); g.lineTo(W - R, y(v)); g.stroke();
  }
  // 1013・1000 の点線と「ここより下＝低め」の札（横に動かすグラフは1日ごとに札）
  const labelAt = [];
  for (let i = 0; i < n; i += o.px ? 24 : n) labelAt.push(x(i) + 4);
  g.textAlign = 'left'; g.textBaseline = 'top'; g.font = '10px system-ui, sans-serif';
  for (const z of LOW_ZONES) {
    if (z.v <= lo || z.v >= hi) continue;
    g.strokeStyle = z.line; g.lineWidth = 1.2; g.setLineDash([5, 4]);
    g.beginPath(); g.moveTo(L, y(z.v)); g.lineTo(W - R, y(z.v)); g.stroke();
    g.setLineDash([]);
    g.fillStyle = z.text;
    for (const lx of labelAt) g.fillText(`${z.v}より下＝${z.name}`, lx, y(z.v) + 3);
  }
  if (lo >= LOW_ZONES[0].v) {
    g.fillStyle = '#7f8ba3'; g.textBaseline = 'bottom';
    for (const lx of labelAt) g.fillText(`ずっと${LOW_ZONES[0].v}より上（低い所なし）`, lx, H - B - 3);
  }
  const under = [...LOW_ZONES].reverse().find((z) => hi <= z.v);
  if (under) {
    g.fillStyle = under.text; g.textBaseline = 'top';
    for (const lx of labelAt) g.fillText(`ずっと${under.v}より下＝${under.name}`, lx, T + 3);
  }
  g.font = '11px system-ui, sans-serif';

  const yLabels = (ctx, xr) => {
    ctx.fillStyle = '#93a0b8'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.font = '11px system-ui, sans-serif';
    for (let v = Math.ceil(lo / gap) * gap; v <= hi; v += gap) ctx.fillText(String(v), xr, y(v));
  };
  if (o.axisCv) {
    const a = o.axisCv;
    a.width = a.clientWidth * dpr; a.height = H * dpr;
    const ag = a.getContext('2d');
    ag.setTransform(dpr, 0, 0, dpr, 0, 0);
    ag.clearRect(0, 0, a.clientWidth, H);
    yLabels(ag, a.clientWidth - 4);
  } else yLabels(g, L - 6);

  // 時間（3時間ごと）と日の区切り
  const every = step * 3 >= 28 ? 3 : step * 6 >= 28 ? 6 : 24;
  for (let i = 0; i < n; i++) {
    const h = hourOf(t[i]);
    if (h % every !== 0) continue;
    if (every === 24) {
      // まとめて見る時＝日の区切りの線と、その日の真ん中に「2(水)」
      const d = new Date(t[i]);
      g.strokeStyle = DAY_LINE; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x(i), T); g.lineTo(x(i), H - B); g.stroke();
      g.lineWidth = 1;
      g.fillStyle = startOfDay(t[i]) === startOfDay(Date.now()) ? '#2ee6c8' : '#e8ecf4';
      g.textAlign = 'center'; g.textBaseline = 'alphabetic';
      const mid = Math.min(x(i) + step * 12, W - R - 12);
      g.fillText(`${d.getDate()}`, mid, H - B + 15);
      g.fillText(`(${WEEK[d.getDay()]})`, mid, H - 6);
      continue;
    }
    if (h === 0) {
      // 日の変わり目＝1日おきにうすく色を付け、0時に紫の太い線
      const dayN = Math.round(startOfDay(t[i]) / 86400e3);
      if (dayN % 2) { g.fillStyle = 'rgba(255,255,255,.035)'; g.fillRect(x(i), T, Math.min(24 * step, W - R - x(i)), H - T - B); }
      g.strokeStyle = DAY_LINE; g.lineWidth = 2;
    } else { g.strokeStyle = 'rgba(255,255,255,.06)'; g.lineWidth = 1; }
    g.beginPath(); g.moveTo(x(i), T); g.lineTo(x(i), H - B); g.stroke();
    g.lineWidth = 1;
    g.fillStyle = h === 0 ? '#e8ecf4' : '#93a0b8';
    g.textAlign = x(i) < 10 ? 'left' : 'center'; g.textBaseline = 'alphabetic';
    g.fillText(h + '時', x(i), H - B + 15);
    if (h === 0) {
      // 0時の下に日付の札（今日は水色・ほかは紫）
      const isToday = startOfDay(t[i]) === startOfDay(Date.now());
      const label = dayLabel(t[i]);
      g.font = 'bold 12px system-ui, sans-serif';
      const w = g.measureText(label).width + 12;
      const bx = Math.min(x(i), W - R - w);
      g.fillStyle = isToday ? '#2ee6c8' : DAY_LINE;
      g.beginPath(); g.roundRect ? g.roundRect(bx, H - 19, w, 17, 8) : g.rect(bx, H - 19, w, 17); g.fill();
      g.fillStyle = '#0f1420'; g.textAlign = 'left'; g.textBaseline = 'middle';
      g.fillText(label, bx + 6, H - 10);
      g.font = '11px system-ui, sans-serif';
    }
  }

  // 気圧の線（今より前は少し暗く）
  g.lineWidth = 2.5; g.lineJoin = 'round';
  const seg = (from, to, color) => {
    g.strokeStyle = color; g.beginPath();
    let pen = false;
    for (let i = from; i <= to; i++) {
      if (p[i] == null) { pen = false; continue; }
      pen ? g.lineTo(x(i), y(p[i])) : g.moveTo(x(i), y(p[i]));
      pen = true;
    }
    g.stroke();
  };
  if (o.nowIdx != null) { seg(0, o.nowIdx, '#6f8fd8'); seg(o.nowIdx, n - 1, '#9fc0ff'); } else seg(0, n - 1, '#9fc0ff');

  // めまいの記録
  const seen = {};
  for (const mk of o.marks || []) {
    const fi = (mk.ms - t[0]) / HOUR;
    if (fi < 0 || fi > n - 1) continue;
    const i0 = Math.floor(fi), v = p[i0] != null && p[Math.min(n - 1, i0 + 1)] != null
      ? p[i0] + (p[Math.min(n - 1, i0 + 1)] - p[i0]) * (fi - i0) : p[i0];
    if (v == null) continue;
    const xm = L + step * fi;
    const k = Math.round(xm); const up = (seen[k] = (seen[k] || 0) + 1) - 1; // 同じ時間の2つめは少し上に
    g.globalAlpha = 0.6; g.strokeStyle = mk.color; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(xm, T); g.lineTo(xm, H - B); g.stroke();
    g.globalAlpha = 1; g.fillStyle = mk.color;
    g.beginPath(); g.arc(xm, y(v) - up * 13, 6, 0, Math.PI * 2); g.fill();
  }

  // 今
  // 今＝水色の太い線・光る点・「今 9時」の札（ほかの色＝青い線・黄の注意・赤の警戒・ピンクのめまいと重ならない色）
  if (o.nowIdx != null) {
    const NOW = '#2ee6c8';
    const xn = x(o.nowIdx), yn = y(p[o.nowIdx]);
    g.fillStyle = 'rgba(46,230,200,.10)';
    g.fillRect(xn - step / 2, T, step, H - T - B);
    g.strokeStyle = NOW; g.lineWidth = 3;
    g.beginPath(); g.moveTo(xn, T + 22); g.lineTo(xn, H - B); g.stroke();
    g.fillStyle = 'rgba(46,230,200,.30)';
    g.beginPath(); g.arc(xn, yn, 13, 0, Math.PI * 2); g.fill();
    g.fillStyle = NOW; g.strokeStyle = '#ffffff'; g.lineWidth = 2;
    g.beginPath(); g.arc(xn, yn, 7, 0, Math.PI * 2); g.fill(); g.stroke();
    const label = `今 ${hourOf(t[o.nowIdx])}時`;
    g.font = 'bold 13px system-ui, sans-serif';
    const w = g.measureText(label).width + 16, h = 22;
    const bx = Math.min(Math.max(xn - w / 2, 2), W - w - 2), by = T;
    g.fillStyle = NOW;
    if (g.roundRect) { g.beginPath(); g.roundRect(bx, by, w, h, 11); g.fill(); } else g.fillRect(bx, by, w, h);
    g.fillStyle = '#062a24'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(label, bx + w / 2, by + h / 2 + 1);
    g.textBaseline = 'alphabetic';
  }

  // さわった時間
  if (o.pick && o.pick.type === 'point' && p[o.pick.i] != null) {
    const xi = x(o.pick.i);
    g.strokeStyle = '#f3c04d'; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(xi, T); g.lineTo(xi, H - B); g.stroke();
    g.fillStyle = '#f3c04d';
    g.beginPath(); g.arc(xi, y(p[o.pick.i]), 5, 0, Math.PI * 2); g.fill();
  }
}

function indexAt(cv, e) {
  const { L, step, n } = cv._g;
  const rx = e.clientX - cv.getBoundingClientRect().left;
  return Math.max(0, Math.min(n - 1, Math.round((rx - L) / step)));
}

// ---------- 記録 ----------
function loadLogs() { return loadJSON(LOG_KEY) || []; }
function saveLogs(list) { list.sort((a, b) => b.ts - a.ts); saveJSON(LOG_KEY, list); }
let editId = null;

function newEntry(ts, dizzy, headache = false) {
  const place = loadJSON(PLACE_KEY);
  const e = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    ts, dizzy, headache, strength: '', when: [], dur: '', memo: '',
    lat: place ? place.lat : null, lon: place ? place.lon : null,
  };
  const list = loadLogs(); list.push(e); saveLogs(list);
  return e;
}
const hasSymptom = (e) => e.dizzy || e.headache;
function entryTitle(e) {
  if (e.dizzy && e.headache) return '😵🤕 めまいと頭痛の記録';
  if (e.dizzy) return '😵 めまいの記録';
  if (e.headache) return '🤕 頭痛の記録';
  return '📝 メモ';
}

$('dizzyBtn').addEventListener('click', () => {
  const e = newEntry(Date.now(), true);
  $('savedMsg').textContent = `😵 ${hm(e.ts)} のめまいを残しました。様子があれば下に書いてください`;
  openEditor(e.id);
  if (navigator.vibrate) navigator.vibrate(60);
});
$('headBtn').addEventListener('click', () => {
  const e = newEntry(Date.now(), false, true);
  $('savedMsg').textContent = `🤕 ${hm(e.ts)} の頭痛を残しました。様子があれば下に書いてください`;
  openEditor(e.id);
  if (navigator.vibrate) navigator.vibrate(60);
});
$('memoBtn').addEventListener('click', () => {
  const e = newEntry(Date.now(), false);
  $('savedMsg').textContent = '';
  openEditor(e.id);
  $('edMemo').focus();
});

function openEditor(id) {
  const e = loadLogs().find((x) => x.id === id);
  if (!e) return;
  editId = id;
  showTab('kiroku');
  $('editor').classList.remove('hidden');
  $('edTitle').textContent = entryTitle(e);
  $('edTime').value = toInput(e.ts);
  $('edDizzy').classList.toggle('on', !!e.dizzy);
  $('edHead').classList.toggle('on', !!e.headache);
  $('edMemo').value = e.memo;
  $('edSymBox').classList.toggle('hidden', !hasSymptom(e));
  for (const b of $('edStrength').children) b.classList.toggle('on', b.dataset.v === e.strength);
  for (const c of whenBoxes()) c.checked = (e.when || []).includes(c.value);
  $('edDur').value = e.dur || '';
  showEditorPressure(e);
  renderRecent();
  $('editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function showEditorPressure(e) {
  const box = $('edPressure');
  const lat = e.lat ?? loadJSON(PLACE_KEY)?.lat, lon = e.lon ?? loadJSON(PLACE_KEY)?.lon;
  if (lat == null) { box.textContent = '場所を決めると、その時の気圧も出ます'; return; }
  if (e.ts > Date.now() + 7 * 24 * HOUR) { box.textContent = ''; return; }
  box.textContent = 'その時の気圧を調べています…';
  try {
    const r = await pressureAt(e.ts, lat, lon);
    if (editId !== e.id) return;
    box.textContent = r ? 'その時の気圧：' + pressureLine(r) : 'その時の気圧はまだ分かりません';
  } catch { box.textContent = 'その時の気圧は、つながった時に出ます'; }
}

function updateEntry(patch) {
  const list = loadLogs();
  const e = list.find((x) => x.id === editId);
  if (!e) return null;
  Object.assign(e, patch);
  saveLogs(list);
  renderRecent();
  return e;
}
$('edTime').addEventListener('change', () => {
  const ts = new Date($('edTime').value).getTime();
  if (!isNaN(ts)) { const e = updateEntry({ ts }); if (e) showEditorPressure(e); }
});
// めまい・頭痛のボタン＝押すたびに付く／外れる。どちらも外れたら、強さ・どんな時・治まった時間も消す
function onSymptomChange(btn) {
  btn.classList.toggle('on');
  const dizzy = $('edDizzy').classList.contains('on'), headache = $('edHead').classList.contains('on');
  const e = updateEntry({ dizzy, headache, ...(dizzy || headache ? {} : { strength: '', when: [], dur: '' }) });
  if (!e) return;
  $('edSymBox').classList.toggle('hidden', !hasSymptom(e));
  if (!hasSymptom(e)) {
    for (const c of $('edStrength').children) c.classList.remove('on');
    for (const c of whenBoxes()) c.checked = false;
    $('edDur').value = '';
  }
  $('edTitle').textContent = entryTitle(e);
}
$('edDizzy').addEventListener('click', () => onSymptomChange($('edDizzy')));
$('edHead').addEventListener('click', () => onSymptomChange($('edHead')));
function whenBoxes() { return [...$('edWhen').querySelectorAll('input')]; }
$('edWhen').addEventListener('change', () => updateEntry({ when: whenBoxes().filter((c) => c.checked).map((c) => c.value) }));
$('edDur').addEventListener('change', () => updateEntry({ dur: $('edDur').value }));
$('edSave').addEventListener('click', () => {
  updateEntry({ memo: $('edMemo').value });
  closeEditor();
  $('savedMsg').textContent = '保存しました';
});
$('edStrength').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  const cur = loadLogs().find((x) => x.id === editId);
  const v = cur && cur.strength === b.dataset.v ? '' : b.dataset.v;
  updateEntry({ strength: v });
  for (const c of $('edStrength').children) c.classList.toggle('on', c.dataset.v === v);
});
$('edMemo').addEventListener('input', () => updateEntry({ memo: $('edMemo').value }));
$('edClose').addEventListener('click', closeEditor);
$('edDelete').addEventListener('click', () => {
  if (!confirm('この記録を消しますか？（元に戻せません）')) return;
  saveLogs(loadLogs().filter((x) => x.id !== editId));
  closeEditor();
  $('savedMsg').textContent = '消しました';
});
function closeEditor() {
  // 何も書いていないメモは残さない
  const e = loadLogs().find((x) => x.id === editId);
  if (e && !hasSymptom(e) && !e.memo.trim()) saveLogs(loadLogs().filter((x) => x.id !== editId));
  editId = null;
  $('editor').classList.add('hidden');
  renderRecent();
}

function entryHTML(e, withDay) {
  const st = e.strength ? '（' + esc(e.strength) + '）' : '';
  let tag = '';
  if (e.dizzy) tag += '<span class="tag">😵 めまい</span>';
  if (e.headache) tag += '<span class="tag" style="color:#ffb066">🤕 頭痛</span>';
  if (hasSymptom(e)) tag += `<span class="tag" style="color:#c9d3e6">${st}</span>`;
  else tag = '<span class="tag" style="color:#9fc0ff">📝 メモ</span>';
  const more = [(e.when || []).join('・'), e.dur ? '⏱ ' + (e.dur === 'まだ続いている' ? e.dur : e.dur + 'で治まった') : ''].filter(Boolean).join('　');
  return `<div><span class="when">${withDay ? dayLabel(e.ts) + ' ' : ''}${hm(e.ts)}</span>${tag}</div>`
    + (hasSymptom(e) && more ? `<div class="memo">${esc(more)}</div>` : '')
    + (e.memo ? `<div class="memo">${esc(e.memo)}</div>` : '');
}
// 記録のタブの頭に今日の日付と曜日を大きく
function renderToday() {
  const d = new Date();
  const wd = d.getDay();
  $('today').innerHTML = `<div class="y">${d.getFullYear()}年</div>`
    + `<span class="d">${d.getMonth() + 1}月${d.getDate()}日</span>`
    + `<span class="w${wd === 0 ? ' sun' : wd === 6 ? ' sat' : ''}">(${WEEK[wd]})</span>`;
}
function renderRecent() {
  const ul = $('recent');
  const list = loadLogs().sort((a, b) => b.ts - a.ts).slice(0, 10);
  ul.innerHTML = list.length ? '' : '<li class="empty">まだ記録はありません</li>';
  for (const e of list) {
    const li = document.createElement('li');
    li.innerHTML = entryHTML(e, true);
    if (e.id === editId) li.style.outline = '2px solid #ff8fb4';
    li.addEventListener('click', () => openEditor(e.id));
    ul.appendChild(li);
  }
}

// ---------- カレンダー ----------
let calY, calM, selDay = null;
{ const d = new Date(); calY = d.getFullYear(); calM = d.getMonth(); }

$('calPrev').addEventListener('click', () => { calM--; if (calM < 0) { calM = 11; calY--; } renderCal(); });
$('calNext').addEventListener('click', () => { calM++; if (calM > 11) { calM = 0; calY++; } renderCal(); });

// 年をさわる＝日付を選ぶ画面（年・月・日を一度に）／月をさわる＝月のリスト
$('calDate').addEventListener('click', () => { try { $('calDate').showPicker(); } catch { /* さわっただけで開く端末もある */ } });
$('calDate').addEventListener('change', () => {
  const [y, m, d] = $('calDate').value.split('-').map(Number);
  if (!y) return;
  calY = y; calM = m - 1; selDay = new Date(y, m - 1, d).getTime();
  renderCal(); renderDay();
});
$('calMonthSel').addEventListener('change', () => { calM = Number($('calMonthSel').value); renderCal(); });
$('calToday').addEventListener('click', () => {
  const now = new Date();
  calY = now.getFullYear(); calM = now.getMonth(); selDay = startOfDay(now.getTime());
  renderCal(); renderDay();
});

function renderCal() {
  $('calYearBtn').textContent = `${calY}年 ▾`;
  $('calMonthSel').value = String(calM);
  $('calDate').value = dateStr(selDay != null && new Date(selDay).getMonth() === calM && new Date(selDay).getFullYear() === calY ? selDay : new Date(calY, calM, 1).getTime());
  const grid = $('calGrid');
  grid.innerHTML = '';
  WEEK.forEach((w, i) => {
    const el = document.createElement('div');
    el.className = 'wd' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '');
    el.textContent = w;
    grid.appendChild(el);
  });
  const first = new Date(calY, calM, 1);
  for (let i = 0; i < first.getDay(); i++) grid.appendChild(document.createElement('div'));
  const days = new Date(calY, calM + 1, 0).getDate();
  const logs = loadLogs();
  const today = startOfDay(Date.now());
  for (let d = 1; d <= days; d++) {
    const ms = new Date(calY, calM, d).getTime();
    const mine = logs.filter((e) => startOfDay(e.ts) === ms);
    const dz = mine.some((e) => e.dizzy);
    const hd = mine.some((e) => e.headache);
    const memo = mine.some((e) => !hasSymptom(e) || e.memo);
    const wd = new Date(ms).getDay();
    const b = document.createElement('button');
    b.className = 'day' + (dz ? ' dz' : '') + (ms === today ? ' today' : '') + (ms === selDay ? ' sel' : '') + (wd === 0 ? ' sun' : wd === 6 ? ' sat' : '');
    b.innerHTML = `<span class="n">${d}</span><span class="ms">${hd ? '<span class="m h"></span>' : ''}${memo ? '<span class="m"></span>' : ''}</span>`;
    b.addEventListener('click', () => { selDay = ms; renderCal(); renderDay(); });
    grid.appendChild(b);
  }
}

let dayData = null;
async function renderDay() {
  if (selDay == null) { $('dayCard').classList.add('hidden'); return; }
  $('dayCard').classList.remove('hidden');
  const future = selDay > startOfDay(Date.now());
  $('dayTitle').textContent = dayLabel(selDay) + (future ? '（予報）' : '');

  const ul = $('dayEntries');
  const mine = loadLogs().filter((e) => startOfDay(e.ts) === selDay).sort((a, b) => a.ts - b.ts);
  ul.innerHTML = mine.length ? '' : '<li class="empty">この日の記録はありません</li>';
  for (const e of mine) {
    const li = document.createElement('li');
    li.innerHTML = entryHTML(e, false) + '<div class="pr" data-pr></div>';
    li.addEventListener('click', () => openEditor(e.id));
    ul.appendChild(li);
  }

  const place = loadJSON(PLACE_KEY);
  const lat = mine.find((e) => e.lat != null)?.lat ?? place?.lat;
  const lon = mine.find((e) => e.lon != null)?.lon ?? place?.lon;
  $('dayEvents').innerHTML = '';
  $('dayPick').innerHTML = 'グラフをさわると、その時間の気圧が出ます';
  const cv = $('dayChart');
  if (lat == null) { $('daySummary').textContent = '場所を決めると、この日の気圧が出ます'; cv.classList.add('hidden'); return; }
  if (selDay > startOfDay(Date.now()) + 6 * 24 * HOUR) { $('daySummary').textContent = '7日より先の気圧はまだ分かりません'; cv.classList.add('hidden'); return; }
  $('daySummary').textContent = '気圧を調べています…';
  const want = selDay;
  try {
    const full = await getDay(selDay, lat, lon);
    if (want !== selDay) return;
    const s0 = full.s0;
    const downs = runsOf(full.t, full.p, -1), ups = runsOf(full.t, full.p, 1);
    const n = full.t.length - s0;
    const day = { t: full.t.slice(s0), p: full.p.slice(s0), lv: bandOf(full.t.length, downs).slice(s0), runs: shiftRuns(downs, s0, n), full, s0 };
    dayData = day;
    const vals = day.p.filter((v) => v != null);
    if (!vals.length) { $('daySummary').textContent = 'この日の気圧はまだ分かりません'; cv.classList.add('hidden'); return; }
    const hiV = Math.max(...vals), loV = Math.min(...vals);
    const loT = day.t[day.p.indexOf(loV)], hiT = day.t[day.p.indexOf(hiV)];
    $('daySummary').innerHTML = `<b>${loV.toFixed(1)}〜${hiV.toFixed(1)} hPa</b>（いちばん低い ${hourOf(loT)}時・いちばん高い ${hourOf(hiT)}時・差 ${(hiV - loV).toFixed(1)}）`;

    // 急に下がった・上がった時間（気圧のタブの「注意・警戒」と同じ決まり）
    const inDay = (r) => r.e >= s0;
    const evs = [...downs.filter(inDay), ...ups.filter(inDay)].sort((a, b) => a.s - b.s);
    const evBox = $('dayEvents');
    if (!evs.length) evBox.innerHTML = '<div class="ev none">急な上がり下がりはありませんでした</div>';
    for (const ev of evs) {
      const div = document.createElement('div');
      div.className = 'ev ' + (ev.dir < 0 ? 'down' : 'up');
      div.innerHTML = ev.dir < 0
        ? `<span class="badge lv${ev.peak}">${MARK[ev.peak]} ${LEVELS[ev.peak].name}</span> ⬇️ <b>急に下がった</b><br>${rangeText(ev.start, ev.end)}（約${ev.amount.toFixed(1)}hPa）`
        : `⬆️ <b>急に上がった</b><br>${rangeText(ev.start, ev.end)}（約${ev.amount.toFixed(1)}hPa）`;
      evBox.appendChild(div);
    }

    // 記録ごとに「その時の気圧」
    const prEls = ul.querySelectorAll('[data-pr]');
    mine.forEach((e, k) => {
      let i = day.t.findIndex((x) => x > e.ts + HOUR / 2) - 1;
      if (i < 0) i = day.t.length - 1;
      const gi = i + s0;
      if (full.p[gi] == null || !prEls[k]) return;
      prEls[k].textContent = 'その時の気圧 ' + pressureLine({ p: full.p[gi], c: change3(full.t, full.p, gi) });
    });

    cv.classList.remove('hidden');
    drawDay(null);
  } catch {
    $('daySummary').textContent = 'つながりませんでした。電波のある所でもう一度押してください。';
    cv.classList.add('hidden');
  }
}

function drawDay(pick) {
  if (!dayData) return;
  const now = Date.now();
  const nowIdx = sameDay(dayData.t[0], now) ? dayData.t.filter((x) => x <= now).length - 1 : null;
  drawChart($('dayChart'), dayData, {
    nowIdx: nowIdx != null && nowIdx >= 0 ? nowIdx : null, pick, runs: dayData.runs,
    marks: dizzyMarks(dayData.t[0], dayData.t[dayData.t.length - 1] + HOUR),
  });
}
$('dayChart').addEventListener('click', (e) => {
  if (!dayData) return;
  const i = indexAt($('dayChart'), e);
  $('dayPick').innerHTML = pointText(dayData.full, i + dayData.s0);
  drawDay({ type: 'point', i });
});

$('dayAdd').addEventListener('click', () => {
  if (selDay == null) return;
  const now = Date.now();
  const ts = sameDay(selDay, now) ? now : selDay + 12 * HOUR;
  const e = newEntry(ts, false);
  openEditor(e.id);
});

// 記録の控え
$('exportBtn').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ app: 'kiatu-cheak', logs: loadLogs() }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `kiatu_kiroku_${dateStr(Date.now())}.json`;
  a.click();
  $('backupMsg').textContent = `${loadLogs().length}件を書き出しました（ダウンロードの所に入ります）`;
});
$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async () => {
  const f = $('importFile').files[0];
  if (!f) return;
  try {
    const got = JSON.parse(await f.text()).logs || [];
    const list = loadLogs();
    const ids = new Set(list.map((e) => e.id));
    let added = 0;
    for (const e of got) if (e && e.id && typeof e.ts === 'number' && !ids.has(e.id)) { list.push(e); added++; }
    saveLogs(list);
    $('backupMsg').textContent = `${added}件を読み込みました`;
    renderCal(); renderRecent();
  } catch { $('backupMsg').textContent = '読み込めませんでした（このアプリで書き出したファイルを選んでください）'; }
  $('importFile').value = '';
});

// ---------- タブ ----------
function showTab(name) {
  for (const t of ['kiatu', 'kiroku', 'cal']) $('tab-' + t).classList.toggle('hidden', t !== name);
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === name);
  if (name !== 'kiroku' && editId) closeEditor();
  if (name === 'kiatu') drawMain();
  if (name === 'kiroku') { renderToday(); renderRecent(); }
  if (name === 'cal') { renderCal(); renderDay(); }
  window.scrollTo(0, 0);
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));

window.addEventListener('resize', () => { drawMain(); if (!$('tab-cal').classList.contains('hidden')) drawDay(null); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
renderRecent();
refresh(false);
