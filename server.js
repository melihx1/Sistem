// TikTok Canlı Kazanç Overlay - sunucu
// Çalıştır: npm start  ->  http://localhost:3000
import express from 'express';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const CONFIG_FILE = path.join(__dirname, 'config.json');
const STATE_FILE = path.join(__dirname, 'state.json');

// ---------- Ayarlar ----------
const DEFAULT_CONFIG = {
  username: '',
  tlPerCoin: 0.22,                 // 1 jeton = kaç TL (yayıncının eline geçen tahmini)
  levels: [100, 250, 500, 1000, 2000, 3500, 5000, 7500, 10000, 15000, 25000, 50000],
  hypeWindowSec: 30,               // HYPE çarpanı: son X saniyedeki hediye sayısı
  showShares: true,
  showJoins: false,
  autoReconnect: true,
  theme: 'klasik',                 // klasik, gece, neon, pembe, altin, orman, gunbatimi, okyanus
  // Ses
  soundEnabled: true,
  soundVolume: 70,                 // 0-100
  // VIP popup (büyük hediye kutlaması)
  vipEnabled: true,
  vipMinCoins: 50,                 // bu kadar jeton ve üstü hediye -> VIP popup
  vipDurationSec: 5,
  vipTitle: 'VIP DESTEKÇİ',
  vipText: 'ile yayını ateşledi!',
  // Geri sayım sayacı (subathon)
  timerEnabled: false,
  timerStartMinutes: 120,          // sayaç kaç dakikadan başlasın (panelde saat + dakika)
  timerSecPerCoin: 10,             // her 1 jeton kaç saniye eklesin
  timerTitle: 'YAYIN SAYACI',
};

const THEMES = ['klasik', 'gece', 'neon', 'pembe', 'altin', 'orman', 'gunbatimi', 'okyanus'];
const readJson = (file, fallback) => {
  try { return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch { return { ...fallback }; }
};
let config = readJson(CONFIG_FILE, DEFAULT_CONFIG);
// Bulut sunucusu yeniden başlayınca dosyalar silinebilir: kullanıcı adı ortam değişkeninden de verilebilir
if (!config.username && process.env.TIKTOK_USERNAME) config.username = process.env.TIKTOK_USERNAME.replace(/^@/, '');
const saveConfig = () => fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));

// ---------- Yayın durumu ----------
const EMPTY_STATE = { totalCoins: 0, leaders: {}, followers: 0, shares: 0, likes: 0, viewers: 0 };
let state = readJson(STATE_FILE, EMPTY_STATE);
// Sayaç: çalışırken bitiş zamanı (endsAt), dururken kalan süre (remainingMs) saklanır
const freshTimer = () => ({ running: false, endsAt: 0, remainingMs: config.timerStartMinutes * 60000, addedSec: 0 });
if (!state.timer) state.timer = freshTimer();
let saveTimer = null;
const saveState = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFileSync(STATE_FILE, JSON.stringify(state)), 500);
};

let status = { connected: false, message: 'Bağlı değil', roomId: null };
let giftTimes = [];          // HYPE için hediye zamanları
const streaks = new Map();   // devam eden kombo hediyeler: key -> sayılan adet
const vipFired = new Set();  // kombo başına bir kez VIP popup
let lastGift = null;         // overlay yenilenince son hediye kartı geri gelsin

// ---------- Yardımcılar ----------
const pickImg = (img) => img?.urlList?.[0] || img?.url_list?.[0] || img?.url || '';
const userInfo = (u = {}) => ({
  id: String(u.id || u.userId || u.uniqueId || u.displayId || u.nickname || 'anon'),
  name: u.nickname || u.uniqueId || u.displayId || 'Anonim',
  handle: u.uniqueId || u.displayId || '',
  avatar: pickImg(u.avatarThumb) || pickImg(u.profilePicture) || u.profilePictureUrl || '',
});

function levelInfo() {
  const tl = state.totalCoins * config.tlPerCoin;
  const levels = [...config.levels].sort((a, b) => a - b);
  let idx = levels.findIndex((t) => tl < t);
  if (idx === -1) idx = levels.length - 1;   // son seviye de geçildi
  const target = levels[idx] || 1;
  return { level: idx + 1, target, percent: Math.min(100, Math.floor((tl / target) * 100)) };
}

function hype() {
  const now = Date.now();
  giftTimes = giftTimes.filter((t) => now - t < config.hypeWindowSec * 1000);
  return giftTimes.length;
}

// ---------- Sayaç ----------
const timerRemaining = () => {
  const t = state.timer;
  return Math.max(0, t.running ? t.endsAt - Date.now() : t.remainingMs);
};
function timerSet(ms) {
  ms = Math.max(0, ms);
  const t = state.timer;
  if (t.running) t.endsAt = Date.now() + ms; else t.remainingMs = ms;
}
function timerAddSeconds(sec, user) {
  if (!config.timerEnabled || sec === 0) return;
  const left = timerRemaining();
  if (left <= 0 && sec > 0) return;           // süre bittiyse hediye geri açmaz
  timerSet(left + sec * 1000);
  if (sec > 0) state.timer.addedSec += sec;
  saveState();
  broadcast({ type: 'timerAdd', sec, user });
}
setInterval(() => {                           // süre bitince durdur
  const t = state.timer;
  if (t.running && t.endsAt <= Date.now()) {
    t.running = false; t.remainingMs = 0; saveState();
    broadcast({ type: 'timerEnd' }); pushState();
  }
}, 500);

function snapshot() {
  const top = Object.values(state.leaders).sort((a, b) => b.coins - a.coins).slice(0, 3);
  return {
    type: 'state',
    status,
    username: config.username,
    tlPerCoin: config.tlPerCoin,
    timer: {
      enabled: config.timerEnabled, title: config.timerTitle, secPerCoin: config.timerSecPerCoin,
      running: state.timer.running, remainingMs: timerRemaining(), addedSec: state.timer.addedSec, serverNow: Date.now(),
    },
    ui: {
      theme: config.theme,
      soundEnabled: config.soundEnabled, soundVolume: config.soundVolume,
      vipEnabled: config.vipEnabled, vipMinCoins: config.vipMinCoins, vipDurationSec: config.vipDurationSec,
      vipTitle: config.vipTitle, vipText: config.vipText,
    },
    totalCoins: state.totalCoins,
    tl: state.totalCoins * config.tlPerCoin,
    ...levelInfo(),
    hype: hype(),
    top,
    followers: state.followers,
    shares: state.shares,
    likes: state.likes,
    viewers: state.viewers,
  };
}

// ---------- Web sunucusu + WebSocket ----------
const app = express();
app.use(express.json());

// Bulutta çalışırken panel şifresi: PANEL_PASSWORD ortam değişkeni ayarlıysa
// kontrol paneli ve ayar API'si şifre ister. Overlay linki herkese açık kalır.
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
if (PANEL_PASSWORD) {
  app.use((req, res, next) => {
    const open = req.path === '/overlay.html' || req.path.startsWith('/sounds/') || req.path === '/api/sounds';
    if (open) return next();
    const [, b64 = ''] = (req.headers.authorization || '').split(' ');
    const pass = Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':');
    if (pass === PANEL_PASSWORD) return next();
    res.set('WWW-Authenticate', 'Basic realm="Panel", charset="UTF-8"').status(401).send('Şifre gerekli');
  });
}
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const broadcast = (msg) => {
  const data = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(data);
};
const pushState = () => broadcast(snapshot());
const pushEvent = (ev) => { broadcast({ type: 'event', ...ev }); pushState(); };

wss.on('connection', (ws) => {
  ws.send(JSON.stringify(snapshot()));
  if (lastGift) ws.send(JSON.stringify({ type: 'event', ...lastGift }));
});
setInterval(pushState, 3000); // HYPE düşüşü vb. için periyodik güncelleme

// ---------- Olay işleyiciler (gerçek ve demo ortak) ----------
function handleGift({ user, giftName, giftImg, diamonds, giftType, repeatCount, repeatEnd, groupKey }) {
  const u = userInfo(user);
  const count = Math.max(1, Number(repeatCount) || 1);
  let delta, streakKey = null;
  if (giftType === 1) {
    // Kombo hediye: her olayda artan repeatCount gelir, sadece farkı say
    const key = `${u.id}:${giftName}:${groupKey || ''}`;
    const counted = streaks.get(key) || 0;
    delta = Math.max(0, count - counted);
    if (repeatEnd) streaks.delete(key); else streaks.set(key, count);
    streakKey = key;
  } else {
    delta = count;
  }
  if (delta === 0 && !repeatEnd) return;

  const coins = delta * (Number(diamonds) || 0);
  if (coins > 0) {
    state.totalCoins += coins;
    const l = state.leaders[u.id] || { name: u.name, avatar: u.avatar, coins: 0 };
    l.name = u.name; l.avatar = u.avatar || l.avatar; l.coins += coins;
    state.leaders[u.id] = l;
    giftTimes.push(Date.now());
    timerAddSeconds(coins * config.timerSecPerCoin, u);
    saveState();
  }
  // VIP: hediyenin toplam değeri eşiği geçince (komboda bir kez)
  const total = count * diamonds;
  let vip = false;
  if (config.vipEnabled && total >= config.vipMinCoins) {
    const vk = streakKey || `${u.id}:${giftName}:${Date.now()}`;
    if (!vipFired.has(vk)) { vipFired.add(vk); vip = true; }
  }
  if (streakKey && repeatEnd) setTimeout(() => vipFired.delete(streakKey), 60000);
  if (vipFired.size > 500) vipFired.clear();

  lastGift = {
    kind: 'gift', user: u, giftName, giftImg, count,
    combo: giftType === 1, coins: count * diamonds, tl: count * diamonds * config.tlPerCoin,
    streakDone: giftType !== 1 || !!repeatEnd,
  };
  pushEvent({ ...lastGift, newCoins: coins, vip });
}

function handleFollow(user) {
  state.followers += 1; saveState();
  pushEvent({ kind: 'follow', user: userInfo(user) });
}
function handleShare(user) {
  state.shares += 1; saveState();
  if (config.showShares) pushEvent({ kind: 'share', user: userInfo(user) });
}

// ---------- TikTok bağlantısı ----------
let conn = null;
let reconnectTimer = null;
let wantConnected = false;

function setStatus(connected, message, roomId = status.roomId) {
  status = { connected, message, roomId };
  console.log(`[durum] ${message}`);
  pushState();
}

async function connectTikTok() {
  clearTimeout(reconnectTimer);
  if (!config.username) return setStatus(false, 'Kullanıcı adı girilmedi');
  if (conn) { try { conn.disconnect(); } catch {} conn = null; }
  wantConnected = true;
  setStatus(false, `@${config.username} yayınına bağlanılıyor…`);

  const c = new TikTokLiveConnection(config.username, { enableExtendedGiftInfo: false }) // true yapma: ücretli (Business) imza ister;
  conn = c;

  c.on(WebcastEvent.GIFT, (d) => {
    const g = d.gift || d.giftDetails || {};
    const ext = d.extendedGiftInfo || {};
    handleGift({
      user: d.user,
      giftName: g.name || g.giftName || ext.name || 'Hediye',
      giftImg: pickImg(g.image) || pickImg(g.icon) || pickImg(ext.image) || pickImg(ext.icon),
      diamonds: g.diamondCount ?? ext.diamond_count ?? ext.diamondCount ?? 0,
      giftType: g.type ?? g.giftType ?? ext.type,
      repeatCount: d.repeatCount,
      repeatEnd: d.repeatEnd,
      groupKey: d.groupId,
    });
  });
  c.on(WebcastEvent.FOLLOW, (d) => handleFollow(d.user));
  c.on(WebcastEvent.SHARE, (d) => handleShare(d.user));
  c.on(WebcastEvent.LIKE, (d) => {
    const total = Number(d.total) || 0;
    if (total) { state.likes = total; saveState(); }
  });
  c.on(WebcastEvent.ROOM_USER, (d) => { state.viewers = Number(d.total) || state.viewers; });
  c.on(WebcastEvent.MEMBER, (d) => {
    if (config.showJoins) pushEvent({ kind: 'join', user: userInfo(d.user) });
  });
  c.on(WebcastEvent.STREAM_END, () => {
    setStatus(false, 'Yayın bitti');
    scheduleReconnect();
  });
  c.on(ControlEvent.DISCONNECTED, () => {
    if (conn !== c) return;
    setStatus(false, 'Bağlantı koptu');
    scheduleReconnect();
  });
  c.on(ControlEvent.ERROR, (e) => console.error('[hata]', e?.info || e?.message || e));

  try {
    const s = await c.connect();
    if (conn !== c) return;
    setStatus(true, `@${config.username} yayınına bağlı`, s.roomId);
  } catch (err) {
    if (conn !== c) return;
    const offline = err?.constructor?.name === 'UserOfflineError' || /offline|not live|LIVE has ended|Room ID/i.test(String(err?.message));
    setStatus(false, offline ? `@${config.username} şu an canlı değil (ya da kullanıcı adı yanlış) — 15 sn'de bir tekrar deneniyor…` : `Bağlanamadı: ${err?.message || err}`);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (!wantConnected || !config.autoReconnect) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectTikTok, 15000);
}

function disconnectTikTok() {
  wantConnected = false;
  clearTimeout(reconnectTimer);
  if (conn) { const c = conn; conn = null; try { c.disconnect(); } catch {} }
  setStatus(false, 'Bağlantı kesildi');
}

// ---------- Kontrol paneli API ----------
app.get('/api/sounds', (_req, res) => res.json(['hediye', 'vip'].filter((n) => fs.existsSync(path.join(__dirname, 'public', 'sounds', n + '.mp3')))));
app.get('/api/config', (_req, res) => res.json(config));
app.post('/api/config', (req, res) => {
  const b = req.body || {};
  if (typeof b.username === 'string') config.username = b.username.replace(/^@/, '').replace(/.*tiktok\.com\/@?/, '').replace(/\/live.*/, '').trim();
  if (b.tlPerCoin !== undefined && !isNaN(+b.tlPerCoin)) config.tlPerCoin = +b.tlPerCoin;
  if (Array.isArray(b.levels)) config.levels = b.levels.map(Number).filter((n) => n > 0).sort((a, c) => a - c);
  const oldStart = config.timerStartMinutes;
  if (b.timerStartMinutes !== undefined && +b.timerStartMinutes > 0) config.timerStartMinutes = Math.min(60 * 24 * 7, +b.timerStartMinutes);
  if (b.timerSecPerCoin !== undefined && !isNaN(+b.timerSecPerCoin)) config.timerSecPerCoin = Math.max(0, +b.timerSecPerCoin);
  if (typeof b.timerTitle === 'string') config.timerTitle = b.timerTitle.slice(0, 40);
  if (typeof b.timerEnabled === 'boolean') config.timerEnabled = b.timerEnabled;
  // Sayaç hiç başlatılmadıysa yeni başlangıç süresini hemen uygula
  const t = state.timer;
  if (!t.running && t.addedSec === 0 && t.remainingMs === oldStart * 60000) t.remainingMs = config.timerStartMinutes * 60000;
  for (const k of ['soundVolume', 'vipMinCoins', 'vipDurationSec']) if (b[k] !== undefined && !isNaN(+b[k])) config[k] = Math.max(0, +b[k]);
  config.soundVolume = Math.min(100, config.soundVolume);
  if (THEMES.includes(b.theme)) config.theme = b.theme;
  for (const k of ['vipTitle', 'vipText']) if (typeof b[k] === 'string') config[k] = b[k].slice(0, 60);
  for (const k of ['showShares', 'showJoins', 'autoReconnect', 'soundEnabled', 'vipEnabled']) if (typeof b[k] === 'boolean') config[k] = b[k];
  if (b.hypeWindowSec) config.hypeWindowSec = Math.max(5, +b.hypeWindowSec);
  saveConfig(); pushState();
  res.json(config);
});
app.post('/api/connect', (_req, res) => { connectTikTok(); res.json({ ok: true }); });
app.post('/api/disconnect', (_req, res) => { disconnectTikTok(); res.json({ ok: true }); });
app.post('/api/timer/:action', (req, res) => {
  const t = state.timer, a = req.params.action;
  if (a === 'start' && !t.running && timerRemaining() > 0) { t.endsAt = Date.now() + t.remainingMs; t.running = true; }
  else if (a === 'pause' && t.running) { t.remainingMs = timerRemaining(); t.running = false; }
  else if (a === 'reset') state.timer = freshTimer();
  else if (a === 'add') {
    const sec = Number(req.body?.sec) || 0;
    if (sec > 0 && timerRemaining() <= 0) timerSet(sec * 1000); // bittiyse elle eklenen süre tekrar açar
    else timerSet(timerRemaining() + sec * 1000);
    if (sec > 0) broadcast({ type: 'timerAdd', sec, user: { name: 'Yayıncı' } });
  }
  saveState(); pushState(); res.json({ ok: true, remainingMs: timerRemaining() });
});
app.post('/api/reset', (_req, res) => {
  state = { ...EMPTY_STATE, leaders: {}, timer: freshTimer() }; giftTimes = []; streaks.clear(); vipFired.clear(); lastGift = null;
  saveState(); pushState(); res.json({ ok: true });
});

// Demo / test: yayın açmadan overlay'i denemek için
const DEMO_USERS = ['Burak', 'GokSs', 'Serkan ky', 'Ayşe', 'Mehmet', '-ˏˋ BK ˎˊ-', 'Zeynep', 'Emre'];
const DEMO_GIFTS = [
  { name: 'Rose', diamonds: 1, type: 1 }, { name: 'TikTok', diamonds: 1, type: 1 },
  { name: 'Finger Heart', diamonds: 5, type: 1 }, { name: 'Donut', diamonds: 30, type: 1 },
  { name: 'Hand Hearts', diamonds: 100, type: 1 }, { name: 'Galaxy', diamonds: 1000, type: 2 },
];
const demoUser = () => { const n = DEMO_USERS[Math.floor(Math.random() * DEMO_USERS.length)]; return { id: n, nickname: n, uniqueId: n.toLowerCase().replace(/\W/g, '') }; };
app.post('/api/demo/:kind', (req, res) => {
  const k = req.params.kind;
  if (k === 'gift') {
    const g = DEMO_GIFTS[Math.floor(Math.random() * DEMO_GIFTS.length)];
    const n = g.type === 1 ? 1 + Math.floor(Math.random() * 5) : 1;
    handleGift({ user: demoUser(), giftName: g.name, giftImg: '', diamonds: g.diamonds, giftType: g.type, repeatCount: n, repeatEnd: true, groupKey: String(Date.now()) });
  } else if (k === 'vip') {
    const g = { name: 'BFF Necklace', diamonds: 10 };
    handleGift({ user: demoUser(), giftName: g.name, giftImg: '', diamonds: g.diamonds, giftType: 1, repeatCount: Math.max(5, Math.ceil(config.vipMinCoins / 10)), repeatEnd: true, groupKey: String(Date.now()) });
  } else if (k === 'sound') broadcast({ type: 'testSound' });
  else if (k === 'follow') handleFollow(demoUser());
  else if (k === 'share') handleShare(demoUser());
  res.json({ ok: true });
});

server.listen(PORT, () => {
  console.log(`\n  Kontrol paneli : http://localhost:${PORT}`);
  console.log(`  Overlay linki  : http://localhost:${PORT}/overlay.html\n`);
  if (config.username) connectTikTok();
});
