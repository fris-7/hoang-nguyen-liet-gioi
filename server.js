const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ==================== 1. KHỞI TẠO SQLITE DATABASE ====================
const db = new DatabaseSync(path.join(DATA_DIR, 'hoang_nguyen.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash TEXT NOT NULL,
    token TEXT,
    pending_silver INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS saves (
    user_id INTEGER PRIMARY KEY,
    char_name TEXT NOT NULL DEFAULT '',
    race TEXT NOT NULL DEFAULT 'human',
    gender TEXT NOT NULL DEFAULT 'male',
    day INTEGER NOT NULL DEFAULT 1,
    kills INTEGER NOT NULL DEFAULT 0,
    total_lv INTEGER NOT NULL DEFAULT 15,
    story_ch INTEGER NOT NULL DEFAULT 1,
    silver INTEGER NOT NULL DEFAULT 60,
    loc TEXT NOT NULL DEFAULT 'frontier',
    save_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS market_listings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seller_id INTEGER NOT NULL,
    seller_name TEXT NOT NULL,
    mat_id TEXT NOT NULL,
    mat_name TEXT NOT NULL,
    quality TEXT NOT NULL DEFAULT 'tot',
    qty INTEGER NOT NULL,
    price_silver INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    buyer_name TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (seller_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS world_chat (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    sender_name TEXT NOT NULL,
    race TEXT NOT NULL DEFAULT 'human',
    loc TEXT NOT NULL DEFAULT 'frontier',
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS world_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS direct_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user_id INTEGER NOT NULL,
    from_username TEXT NOT NULL,
    to_user_id INTEGER NOT NULL,
    to_username TEXT NOT NULL,
    item_kind TEXT NOT NULL,
    item_json TEXT NOT NULL,
    ask_silver INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    returned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (from_user_id) REFERENCES users(id),
    FOREIGN KEY (to_user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS pvp_stats (
    user_id INTEGER PRIMARY KEY,
    wins INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    rating INTEGER NOT NULL DEFAULT 1000,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS guilds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    leader_id INTEGER NOT NULL,
    level INTEGER NOT NULL DEFAULT 1,
    exp INTEGER NOT NULL DEFAULT 0,
    boss_hp INTEGER NOT NULL DEFAULT 12000,
    boss_max_hp INTEGER NOT NULL DEFAULT 12000,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS guild_members (
    user_id INTEGER PRIMARY KEY,
    guild_id INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    contrib INTEGER NOT NULL DEFAULT 0,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (guild_id) REFERENCES guilds(id)
  );
  CREATE TABLE IF NOT EXISTS mailbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    reward_json TEXT NOT NULL DEFAULT '{}',
    claimed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS casino_rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id INTEGER NOT NULL,
    host_name TEXT NOT NULL,
    target_username TEXT NOT NULL DEFAULT '',
    game_type TEXT NOT NULL DEFAULT 'xidach',
    bet_silver INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    guest_id INTEGER,
    guest_name TEXT,
    result_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (host_id) REFERENCES users(id)
  );
`);

// ==================== 2. BẢO MẬT MẬT KHẨU & TOKEN ====================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored).split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function genToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function maskAccountName(name) {
  const s = String(name || '');
  if (s.length <= 3) return s[0] + '**';
  return s.slice(0, 2) + '***' + s.slice(-2);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  String(cookieHeader).split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch (_) { out[k] = v; }
    }
  });
  return out;
}

function isSecureReq(req) {
  return !!(req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production');
}

function setSessionCookie(req, res, rawToken) {
  const attrs = [
    `hnlg_sid=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=2592000'
  ];
  if (isSecureReq(req)) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req, res) {
  const attrs = ['hnlg_sid=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureReq(req)) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function findUserByRawToken(rawToken) {
  if (!rawToken) return null;
  const hashed = hashToken(rawToken);
  return db.prepare('SELECT id, username, pending_silver FROM users WHERE token = ?').get(hashed);
}

// Chống dò mật khẩu (Rate Limiter theo IP: tối đa 15 lần / 15 phút)
const authAttempts = new Map();
function checkAuthRateLimit(req, res) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'local').split(',')[0].trim();
  const now = Date.now();
  const rec = authAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > rec.resetAt) { rec.count = 0; rec.resetAt = now + 15 * 60 * 1000; }
  rec.count++;
  authAttempts.set(ip, rec);
  if (rec.count > 15) {
    res.status(429).json({ error: 'Quá nhiều lần thử đăng nhập. Vui lòng chờ vài phút rồi thử lại!' });
    return false;
  }
  return true;
}

// ==================== 3. BIẾN ĐỘNG THẾ GIỚI CHUNG TOÀN SERVER ====================
const GLOBAL_REGIONS = ['frontier', 'mistwood', 'ashswamp', 'portcity', 'volcano', 'abyss'];
const GLOBAL_CRISES = [
  { id: 'war', name: 'Chiến Tranh Biên Giới', mult: 1.8, desc: 'Giá vũ khí & khoáng sản tăng mạnh toàn vùng!' },
  { id: 'famine', name: 'Mất Mùa Đói Kém', mult: 2.2, desc: 'Giá lương thực & thực phẩm tăng gấp đôi!' },
  { id: 'plague', name: 'Dịch Bệnh Lan Tràn', mult: 2.0, desc: 'Giá thảo dược & thuốc chữa tăng vọt!' },
  { id: 'horde', name: 'Quái Triều Tràn Về', mult: 1.5, desc: 'Quái vật hung hãn, chiến lợi phẩm thu mua giá cao!' }
];

function getGlobalWorldState() {
  const row = db.prepare(`SELECT value_json FROM world_state WHERE key = 'global_crisis'`).get();
  if (row) {
    try { return JSON.parse(row.value_json); } catch (_) {}
  }
  return rotateGlobalCrisis();
}

function rotateGlobalCrisis() {
  const region = GLOBAL_REGIONS[Math.floor(Math.random() * GLOBAL_REGIONS.length)];
  const crisis = GLOBAL_CRISES[Math.floor(Math.random() * GLOBAL_CRISES.length)];
  const state = {
    region,
    crisis,
    updatedAt: new Date().toISOString()
  };
  db.prepare(`
    INSERT INTO world_state (key, value_json, updated_at)
    VALUES ('global_crisis', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')
  `).run(JSON.stringify(state));
  return state;
}

// ==================== 3B. BOSS THẾ GIỚI TOÀN SERVER ====================
const WORLD_BOSS_POOL = [
  { id: 'ignis_rex', name: '[BOSS THẾ GIỚI] Cự Long Dung Nham — Ignis Rex', maxHp: 25000, lv: 45 },
  { id: 'malakor',   name: '[BOSS THẾ GIỚI] Ma Vương Vực Thẳm — Malakor',   maxHp: 35000, lv: 60 },
  { id: 'titanus',   name: '[BOSS THẾ GIỚI] Cổ Thần Hoang Nguyên — Titanus', maxHp: 45000, lv: 75 }
];

function saveWorldBossState(st) {
  db.prepare(`
    INSERT INTO world_state (key, value_json, updated_at)
    VALUES ('world_boss', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')
  `).run(JSON.stringify(st));
  return st;
}

function spawnNextWorldBoss(prevIdx = -1) {
  const nextIdx = (prevIdx + 1) % WORLD_BOSS_POOL.length;
  const tpl = WORLD_BOSS_POOL[nextIdx];
  return saveWorldBossState({
    cycleIdx: nextIdx,
    bossId: tpl.id,
    name: tpl.name,
    lv: tpl.lv,
    maxHp: tpl.maxHp,
    curHp: tpl.maxHp,
    kills: 0,
    lastKiller: null,
    contributors: {},
    spawnedAt: new Date().toISOString()
  });
}

function getWorldBossState() {
  const row = db.prepare(`SELECT value_json FROM world_state WHERE key = 'world_boss'`).get();
  if (row) {
    try {
      const parsed = JSON.parse(row.value_json);
      if (parsed && parsed.bossId && Number.isFinite(parsed.curHp)) return parsed;
    } catch (_) {}
  }
  return spawnNextWorldBoss(-1);
}

function formatWorldBossPublic(st) {
  const top = Object.values(st.contributors || {})
    .sort((a, b) => b.dmg - a.dmg)
    .slice(0, 10);
  return {
    bossId: st.bossId,
    name: st.name,
    lv: st.lv,
    maxHp: st.maxHp,
    curHp: st.curHp,
    lastKiller: st.lastKiller || null,
    spawnedAt: st.spawnedAt,
    top
  };
}

// ==================== 4. EXPRESS APP & MIDDLEWARE ====================
const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true }
});

app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client-Mode');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Chỉ phục vụ đúng các file giao diện công khai (KHÔNG lộ server.js hay data/*.db!)
app.get(['/', '/index.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'hoang_nguyen_liet_gioi.html'));
});
app.get('/icon.png', (req, res) => res.sendFile(path.join(__dirname, 'icon.png')));
app.get('/icon.ico', (req, res) => res.sendFile(path.join(__dirname, 'icon.ico')));
app.get('/logo.svg', (req, res) => res.sendFile(path.join(__dirname, 'logo.svg')));
app.get('/world_map.jpg', (req, res) => {
  const mp = path.join(__dirname, 'world_map.jpg');
  if (fs.existsSync(mp)) return res.sendFile(mp);
  res.status(404).end();
});
app.get('/map.png', (req, res) => {
  const mp = path.join(__dirname, 'map.png');
  if (fs.existsSync(mp)) return res.sendFile(mp);
  const fb = path.join(__dirname, 'world_map.jpg');
  if (fs.existsSync(fb)) return res.sendFile(fb);
  res.status(404).end();
});
app.get('/town_map.jpg', (req, res) => {
  const mp = path.join(__dirname, 'town_map.jpg');
  if (fs.existsSync(mp)) return res.sendFile(mp);
  res.status(404).end();
});

function extractRawToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.hnlg_sid) return cookies.hnlg_sid;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}

function authRequired(req, res, next) {
  const rawToken = extractRawToken(req);
  if (!rawToken) return res.status(401).json({ error: 'Chưa đăng nhập!' });
  const user = findUserByRawToken(rawToken);
  if (!user) return res.status(401).json({ error: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại!' });
  req.user = user;
  next();
}

// ==================== 5. API ĐĂNG KÝ / ĐĂNG NHẬP (BẢO MẬT — KHÔNG LỘ PASS/ID) ====================
app.post('/api/auth/register', (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!/^[a-zA-Z0-9_À-ỹ ]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Tên tài khoản cần 3–20 ký tự (chữ, số, khoảng trắng, _).' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự để đảm bảo an toàn.' });
  }
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) return res.status(409).json({ error: 'Tên tài khoản đã tồn tại!' });

  const rawToken = genToken();
  const regInfo = db.prepare('INSERT INTO users (username, pass_hash, token) VALUES (?, ?, ?)').run(
    username, hashPassword(password), hashToken(rawToken)
  );
  db.prepare(`INSERT INTO mailbox (user_id, title, body, reward_json) VALUES (?, ?, ?, ?)`).run(
    Number(regInfo.lastInsertRowid),
    '🎁 Tiếp Tế Khởi Hành',
    'Chào mừng bạn bước vào Hoang Nguyên Liệt Giới Online! Mang theo chút bạc lẻ làm lộ phí.',
    JSON.stringify({ silver: 25 })
  );
  setSessionCookie(req, res, rawToken);
  const isDesktop = req.headers['x-client-mode'] === 'desktop';
  res.json({
    ok: true,
    maskedAccount: maskAccountName(username),
    hasSave: false,
    pendingSilver: 0,
    ...(isDesktop ? { token: rawToken } : {})
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT id, username, pass_hash, pending_silver FROM users WHERE username = ?').get(username);
  if (!user || !verifyPassword(password, user.pass_hash)) {
    return res.status(401).json({ error: 'Sai tên tài khoản hoặc mật khẩu!' });
  }
  const rawToken = genToken();
  db.prepare('UPDATE users SET token = ? WHERE id = ?').run(hashToken(rawToken), user.id);
  const save = db.prepare('SELECT char_name FROM saves WHERE user_id = ?').get(user.id);
  setSessionCookie(req, res, rawToken);
  const isDesktop = req.headers['x-client-mode'] === 'desktop';
  res.json({
    ok: true,
    maskedAccount: maskAccountName(user.username),
    charName: save?.char_name || '',
    hasSave: !!save,
    pendingSilver: user.pending_silver || 0,
    ...(isDesktop ? { token: rawToken } : {})
  });
});

app.post('/api/auth/logout', (req, res) => {
  const rawToken = extractRawToken(req);
  if (rawToken) {
    db.prepare('UPDATE users SET token = NULL WHERE token = ?').run(hashToken(rawToken));
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/auth/change-password', authRequired, (req, res) => {
  const oldPass = String(req.body.oldPassword || '');
  const newPass = String(req.body.newPassword || '');
  if (newPass.length < 6) return res.status(400).json({ error: 'Mật khẩu mới cần tối thiểu 6 ký tự!' });
  const row = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(req.user.id);
  if (!row || !verifyPassword(oldPass, row.pass_hash)) {
    return res.status(401).json({ error: 'Mật khẩu hiện tại không đúng!' });
  }
  const newToken = genToken();
  db.prepare('UPDATE users SET pass_hash = ?, token = ? WHERE id = ?').run(
    hashPassword(newPass), hashToken(newToken), req.user.id
  );
  setSessionCookie(req, res, newToken);
  const isDesktop = req.headers['x-client-mode'] === 'desktop';
  res.json({ ok: true, ...(isDesktop ? { token: newToken } : {}) });
});

app.get('/api/auth/me', authRequired, (req, res) => {
  const save = db.prepare('SELECT char_name, day, total_lv, story_ch, updated_at FROM saves WHERE user_id = ?').get(req.user.id);
  res.json({
    maskedAccount: maskAccountName(req.user.username),
    charName: save?.char_name || '',
    pendingSilver: req.user.pending_silver || 0,
    saveMeta: save || null
  });
});

// ==================== 6. API CLOUD SAVE & BẢNG XẾP HẠNG ====================
app.get('/api/save', authRequired, (req, res) => {
  const row = db.prepare('SELECT save_json, updated_at FROM saves WHERE user_id = ?').get(req.user.id);
  if (!row) return res.status(404).json({ error: 'Chưa có dữ liệu lưu trên Cloud!' });
  res.json({
    save: JSON.parse(row.save_json),
    updatedAt: row.updated_at,
    pendingSilver: req.user.pending_silver || 0
  });
});

app.post('/api/save', authRequired, (req, res) => {
  const G = req.body.save;
  if (!G || !G.player || !G.world) {
    return res.status(400).json({ error: 'Dữ liệu Save không hợp lệ!' });
  }
  const p = G.player;
  const totalLv = Object.values(p.skills || {}).reduce((acc, sk) => acc + (Number(sk.lv) || 1), 0);
  const saveStr = JSON.stringify(G);

  db.prepare(`
    INSERT INTO saves (user_id, char_name, race, gender, day, kills, total_lv, story_ch, silver, loc, save_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      char_name = excluded.char_name,
      race = excluded.race,
      gender = excluded.gender,
      day = excluded.day,
      kills = excluded.kills,
      total_lv = excluded.total_lv,
      story_ch = excluded.story_ch,
      silver = excluded.silver,
      loc = excluded.loc,
      save_json = excluded.save_json,
      updated_at = datetime('now')
  `).run(
    req.user.id,
    String(p.name || req.user.username).slice(0, 32),
    String(p.race || 'human'),
    String(p.gender || 'male'),
    Number(G.world.day || 1),
    Number(G.kills || 0),
    totalLv,
    Number(G.storyCh || 1),
    Number(p.silver || 0),
    String(p.loc || 'frontier'),
    saveStr
  );

  res.json({ ok: true, totalLv, updatedAt: new Date().toISOString() });
});

app.get('/api/leaderboard', (req, res) => {
  const rows = db.prepare(`
    SELECT s.char_name, s.race, s.gender, s.day, s.kills, s.total_lv, s.story_ch, s.silver, s.loc, s.updated_at
    FROM saves s
    ORDER BY s.total_lv DESC, s.kills DESC, s.day DESC
    LIMIT 30
  `).all();
  res.json({ leaderboard: rows });
});

// ==================== 7. API CHỢ GIAO DỊCH TOÀN SERVER ====================
app.get('/api/market', (req, res) => {
  const listings = db.prepare(`
    SELECT id, seller_id, seller_name, mat_id, mat_name, quality, qty, price_silver, created_at
    FROM market_listings
    WHERE status = 'active'
    ORDER BY id DESC
    LIMIT 60
  `).all();
  res.json({ listings });
});

app.post('/api/market/list', authRequired, (req, res) => {
  const matId = String(req.body.matId || '').trim();
  const matName = String(req.body.matName || '').trim().slice(0, 50);
  const quality = ['tho', 'tot', 'hoanmy'].includes(req.body.quality) ? req.body.quality : 'tot';
  const qty = Math.max(1, Math.min(99, parseInt(req.body.qty, 10) || 1));
  const priceSilver = Math.max(5, Math.min(50000, parseInt(req.body.priceSilver, 10) || 10));
  const sellerName = String(req.body.sellerName || req.user.username).slice(0, 32);

  if (!matId || !matName) return res.status(400).json({ error: 'Thiếu thông tin nguyên liệu!' });

  const info = db.prepare(`
    INSERT INTO market_listings (seller_id, seller_name, mat_id, mat_name, quality, qty, price_silver)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(req.user.id, sellerName, matId, matName, quality, qty, priceSilver);

  io.emit('market:update');
  res.json({ ok: true, id: Number(info.lastInsertRowid) });
});

app.post('/api/market/buy', authRequired, (req, res) => {
  const listingId = parseInt(req.body.listingId, 10);
  const buyerName = String(req.body.buyerName || req.user.username).slice(0, 32);
  const item = db.prepare(`SELECT * FROM market_listings WHERE id = ? AND status = 'active'`).get(listingId);
  if (!item) return res.status(404).json({ error: 'Món hàng đã có người mua hoặc đã bị hủy!' });
  if (item.seller_id === req.user.id) return res.status(400).json({ error: 'Không thể tự mua hàng của chính mình!' });

  const upd = db.prepare(`
    UPDATE market_listings SET status = 'sold', buyer_name = ? WHERE id = ? AND status = 'active'
  `).run(buyerName, listingId);
  if (upd.changes === 0) return res.status(409).json({ error: 'Món hàng vừa được người khác mua!' });

  // Cộng bạc chờ nhận cho người bán
  db.prepare(`UPDATE users SET pending_silver = pending_silver + ? WHERE id = ?`).run(item.price_silver, item.seller_id);

  io.emit('market:update');
  io.emit('world:notice', { text: `[Chợ Toàn Server] ${buyerName} vừa mua ${item.qty}x ${item.mat_name} của ${item.seller_name} với giá ${item.price_silver} Bạc.` });

  res.json({ ok: true, item });
});

app.post('/api/market/cancel', authRequired, (req, res) => {
  const listingId = parseInt(req.body.listingId, 10);
  const item = db.prepare(`SELECT * FROM market_listings WHERE id = ? AND seller_id = ? AND status = 'active'`).get(listingId, req.user.id);
  if (!item) return res.status(404).json({ error: 'Không tìm thấy đơn hàng của bạn!' });

  const upd = db.prepare(`UPDATE market_listings SET status = 'cancelled' WHERE id = ? AND seller_id = ? AND status = 'active'`).run(listingId, req.user.id);
  if (upd.changes === 0) return res.status(409).json({ error: 'Đơn hàng đã được hủy hoặc đã có người mua!' });
  io.emit('market:update');
  res.json({ ok: true, item });
});

app.post('/api/market/claim', authRequired, (req, res) => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT pending_silver FROM users WHERE id = ?').get(req.user.id);
    const amount = row ? (row.pending_silver || 0) : 0;
    if (amount > 0) {
      db.prepare('UPDATE users SET pending_silver = 0 WHERE id = ?').run(req.user.id);
    }
    db.exec('COMMIT');
    res.json({ ok: true, claimed: amount });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: 'Lỗi khi nhận bạc!' });
  }
});

// ==================== 7B. API TRADE ĐỒ TRỰC TIẾP VỚI BẠN BÈ ONLINE (P2P DIRECT TRADE) ====================
app.get('/api/trades', authRequired, (req, res) => {
  const incoming = db.prepare(`
    SELECT id, from_username, to_username, item_kind, item_json, ask_silver, note, status, created_at
    FROM direct_trades
    WHERE to_user_id = ? AND status = 'pending'
    ORDER BY id DESC LIMIT 30
  `).all(req.user.id);

  const outgoing = db.prepare(`
    SELECT id, from_username, to_username, item_kind, item_json, ask_silver, note, status, returned, created_at
    FROM direct_trades
    WHERE from_user_id = ? AND (status = 'pending' OR (status IN ('rejected','cancelled') AND returned = 0))
    ORDER BY id DESC LIMIT 30
  `).all(req.user.id);

  res.json({ incoming, outgoing, pendingSilver: req.user.pending_silver || 0 });
});

app.post('/api/trades/send', authRequired, (req, res) => {
  const toUsername = String(req.body.toUsername || '').trim();
  const itemKind = req.body.itemKind === 'gear' ? 'gear' : 'mat';
  const itemObj = req.body.item;
  const askSilver = Math.max(0, Math.min(50000, parseInt(req.body.askSilver, 10) || 0));
  const note = String(req.body.note || '').trim().slice(0, 80);

  if (!toUsername || !itemObj) return res.status(400).json({ error: 'Thiếu tên bạn bè hoặc vật phẩm gửi!' });
  const target = db.prepare('SELECT id, username FROM users WHERE username = ?').get(toUsername);
  if (!target) return res.status(404).json({ error: `Không tìm thấy tài khoản "${toUsername}" trên server!` });
  if (target.id === req.user.id) return res.status(400).json({ error: 'Không thể tự giao dịch với chính mình!' });

  const info = db.prepare(`
    INSERT INTO direct_trades (from_user_id, from_username, to_user_id, to_username, item_kind, item_json, ask_silver, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.user.id, req.user.username, target.id, target.username, itemKind, JSON.stringify(itemObj), askSilver, note);

  io.emit('trade:update', { toUsername: target.username, fromUsername: req.user.username });
  res.json({ ok: true, id: Number(info.lastInsertRowid), toUsername: target.username });
});

app.post('/api/trades/accept', authRequired, (req, res) => {
  const tradeId = parseInt(req.body.tradeId, 10);
  db.exec('BEGIN IMMEDIATE');
  try {
    const tr = db.prepare(`SELECT * FROM direct_trades WHERE id = ? AND to_user_id = ? AND status = 'pending'`).get(tradeId, req.user.id);
    if (!tr) { db.exec('ROLLBACK'); return res.status(404).json({ error: 'Giao dịch không tồn tại hoặc đã được xử lý!' }); }
    const upd = db.prepare(`UPDATE direct_trades SET status = 'accepted' WHERE id = ? AND status = 'pending'`).run(tradeId);
    if (upd.changes === 0) { db.exec('ROLLBACK'); return res.status(409).json({ error: 'Giao dịch đã được xử lý!' }); }
    if (tr.ask_silver > 0) {
      db.prepare(`UPDATE users SET pending_silver = pending_silver + ? WHERE id = ?`).run(tr.ask_silver, tr.from_user_id);
    }
    db.exec('COMMIT');
    io.emit('trade:update', { toUsername: tr.to_username, fromUsername: tr.from_username });
    res.json({ ok: true, trade: { ...tr, item: JSON.parse(tr.item_json) } });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: 'Lỗi xử lý giao dịch!' });
  }
});

app.post('/api/trades/reject', authRequired, (req, res) => {
  const tradeId = parseInt(req.body.tradeId, 10);
  const tr = db.prepare(`SELECT * FROM direct_trades WHERE id = ? AND (to_user_id = ? OR from_user_id = ?) AND status = 'pending'`).get(tradeId, req.user.id, req.user.id);
  if (!tr) return res.status(404).json({ error: 'Không tìm thấy giao dịch đang chờ!' });
  const newStatus = tr.from_user_id === req.user.id ? 'cancelled' : 'rejected';
  const upd = db.prepare(`UPDATE direct_trades SET status = ? WHERE id = ? AND status = 'pending'`).run(newStatus, tradeId);
  if (upd.changes === 0) return res.status(409).json({ error: 'Giao dịch đã được xử lý!' });
  io.emit('trade:update', { toUsername: tr.to_username, fromUsername: tr.from_username });
  res.json({ ok: true });
});

app.post('/api/trades/reclaim', authRequired, (req, res) => {
  const tradeId = parseInt(req.body.tradeId, 10);
  db.exec('BEGIN IMMEDIATE');
  try {
    const tr = db.prepare(`SELECT * FROM direct_trades WHERE id = ? AND from_user_id = ? AND status IN ('rejected','cancelled') AND returned = 0`).get(tradeId, req.user.id);
    if (!tr) { db.exec('ROLLBACK'); return res.status(404).json({ error: 'Không có vật phẩm nào cần hoàn trả!' }); }
    const upd = db.prepare(`UPDATE direct_trades SET returned = 1 WHERE id = ? AND returned = 0`).run(tradeId);
    if (upd.changes === 0) { db.exec('ROLLBACK'); return res.status(409).json({ error: 'Vật phẩm đã được nhận lại!' }); }
    db.exec('COMMIT');
    res.json({ ok: true, itemKind: tr.item_kind, item: JSON.parse(tr.item_json) });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: 'Lỗi hoàn trả vật phẩm!' });
  }
});

// ==================== 7C. API ĐẤU TRƯỜNG PVP ONLINE ====================
app.get('/api/pvp/opponents', authRequired, (req, res) => {
  const rows = db.prepare(`
    SELECT u.id AS user_id, u.username, s.char_name, s.race, s.gender, s.total_lv, s.kills, s.save_json,
           COALESCE(p.wins, 0) AS pvp_wins, COALESCE(p.losses, 0) AS pvp_losses, COALESCE(p.rating, 1000) AS rating
    FROM saves s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN pvp_stats p ON p.user_id = u.id
    WHERE u.id != ?
    ORDER BY rating DESC, s.total_lv DESC
    LIMIT 25
  `).all(req.user.id);

  const opponents = rows.map(r => {
    let hp = 100, spd = 20, dmg = 16, avgArm = 4, wepName = 'Tay không', companions = [], pets = [], towerBest = 0;
    try {
      const sv = JSON.parse(r.save_json);
      const pl = sv.player || {};
      hp = Number(pl.maxHp) || 100;
      const spdLv = pl.skills?.speed?.lv || 1;
      spd = Math.max(12, Math.round(18 + spdLv * 0.65));
      const w = pl.equip?.main_hand;
      const mLv = Math.max(pl.skills?.melee?.lv || 1, pl.skills?.ranged?.lv || 1, pl.skills?.qi?.lv || 1);
      dmg = Math.round((w?.dmg || 10) + mLv * 1.1);
      wepName = w ? w.name : 'Tay không';
      const armPieces = Object.values(pl.equip || {}).filter(x => x && x.armor > 0);
      avgArm = Math.round(armPieces.reduce((a, b) => a + b.armor, 0) / 3);
      const rawComps = Array.isArray(sv.companions) && sv.companions.length ? sv.companions : (sv.slave ? [sv.slave] : []);
      companions = rawComps.filter(c => c && c.maxHp > 0).slice(0, 2).map(c => ({
        name: c.name, hp: c.maxHp, dmg: (c.equip?.main_hand?.dmg || 12) + (c.skills?.melee || 6), spd: 20, isMage: !!c.isMage
      }));
      const rawPets = Array.isArray(sv.activePets) && sv.activePets.length ? sv.activePets : (sv.pet ? [sv.pet] : []);
      pets = rawPets.filter(pt => pt && pt.maxHp > 0).slice(0, 2).map(pt => ({
        name: pt.name, hp: pt.maxHp, dmg: pt.dmg || 16, spd: pt.spd || 26, row: pt.row || 0
      }));
      towerBest = Number(sv.tower?.bestFloor || 0);
    } catch (_) {}
    return {
      userId: r.user_id, charName: r.char_name,
      race: r.race, gender: r.gender, totalLv: r.total_lv,
      hp, spd, dmg, avgArm, wepName, companions, pets, towerBest,
      wins: r.pvp_wins, losses: r.pvp_losses, rating: r.rating
    };
  });

  const me = db.prepare('SELECT wins, losses, rating FROM pvp_stats WHERE user_id = ?').get(req.user.id) || { wins: 0, losses: 0, rating: 1000 };
  res.json({ opponents, myStats: me });
});

app.post('/api/pvp/result', authRequired, (req, res) => {
  const oppUserId = parseInt(req.body.oppUserId, 10);
  const oppName = String(req.body.oppName || 'Đối thủ').slice(0, 32);
  const myCharName = String(req.body.myCharName || req.user.username).slice(0, 32);
  const won = !!req.body.won;

  db.prepare(`
    INSERT INTO pvp_stats (user_id, wins, losses, rating)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      wins = wins + excluded.wins,
      losses = losses + excluded.losses,
      rating = MAX(800, rating + ?)
  `).run(req.user.id, won ? 1 : 0, won ? 0 : 1, won ? 1025 : 985, won ? 25 : -15);

  if (oppUserId && oppUserId !== req.user.id) {
    db.prepare(`
      INSERT INTO pvp_stats (user_id, wins, losses, rating)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        wins = wins + excluded.wins,
        losses = losses + excluded.losses,
        rating = MAX(800, rating + ?)
    `).run(oppUserId, won ? 0 : 1, won ? 1 : 0, won ? 990 : 1015, won ? -10 : 15);
  }

  if (won) {
    io.emit('world:notice', { text: `⚔ [ĐẤU TRƯỜNG PVP] ${myCharName} vừa đánh bại ${oppName} trên Đấu Trường Hoang Nguyên!` });
  }
  const myStats = db.prepare('SELECT wins, losses, rating FROM pvp_stats WHERE user_id = ?').get(req.user.id);
  res.json({ ok: true, myStats });
});

// ==================== 7D. API BOSS THẾ GIỚI TOÀN SERVER ====================
app.get('/api/worldboss', (req, res) => {
  res.json({ boss: formatWorldBossPublic(getWorldBossState()) });
});

app.post('/api/worldboss/attack', authRequired, (req, res) => {
  const dmg = Math.max(0, Math.min(15000, Math.round(Number(req.body?.damage) || 0)));
  const charName = String(req.body?.charName || req.user.username).slice(0, 32);
  let st = getWorldBossState();
  let killed = false;
  let killedBossId = st.bossId;
  let killedBossName = st.name;

  if (dmg > 0) {
    st.curHp = Math.max(0, st.curHp - dmg);
    const key = String(req.user.id);
    if (!st.contributors) st.contributors = {};
    if (!st.contributors[key]) {
      st.contributors[key] = { charName, dmg: 0, raids: 0 };
    }
    st.contributors[key].charName = charName;
    st.contributors[key].dmg += dmg;
    st.contributors[key].raids += 1;

    if (st.curHp <= 0) {
      killed = true;
      const next = spawnNextWorldBoss(st.cycleIdx ?? 0);
      next.lastKiller = `${charName} vừa hạ gục ${killedBossName}!`;
      st = saveWorldBossState(next);
      io.emit('world:notice', { text: `🐉 [BOSS THẾ GIỚI BỊ HẠ GỤC] ${charName} đã tung đòn kết liễu ${killedBossName}! Boss mới [${st.name}] vừa xuất hiện!` });
    } else {
      saveWorldBossState(st);
    }
    io.emit('worldboss:update', formatWorldBossPublic(st));
  }

  res.json({
    ok: true,
    killed,
    killedBossId,
    boss: formatWorldBossPublic(st)
  });
});

// ==================== 7E. API BANG HỘI (GUILD) & HÒM THƯ (MAILBOX) ====================
app.get('/api/guild', authRequired, (req, res) => {
  const mem = db.prepare('SELECT guild_id, role, contrib FROM guild_members WHERE user_id = ?').get(req.user.id);
  let myGuild = null;
  let members = [];
  if (mem) {
    myGuild = db.prepare('SELECT id, name, level, exp, boss_hp, boss_max_hp, created_at FROM guilds WHERE id = ?').get(mem.guild_id);
    members = db.prepare(`
      SELECT COALESCE(s.char_name, 'Thành viên') AS char_name, COALESCE(s.total_lv, 15) AS total_lv, gm.role, gm.contrib
      FROM guild_members gm
      LEFT JOIN saves s ON s.user_id = gm.user_id
      WHERE gm.guild_id = ?
      ORDER BY gm.contrib DESC LIMIT 30
    `).all(mem.guild_id);
  }
  const guilds = db.prepare(`
    SELECT g.id, g.name, g.level, g.boss_hp, g.boss_max_hp, COUNT(gm.user_id) AS member_count
    FROM guilds g
    LEFT JOIN guild_members gm ON gm.guild_id = g.id
    GROUP BY g.id
    ORDER BY g.level DESC, member_count DESC LIMIT 20
  `).all();
  res.json({ myGuild, myRole: mem?.role || null, members, guilds });
});

app.post('/api/guild/create', authRequired, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 24);
  if (name.length < 3) return res.status(400).json({ error: 'Tên Bang Hội cần 3–24 ký tự!' });
  const inG = db.prepare('SELECT guild_id FROM guild_members WHERE user_id = ?').get(req.user.id);
  if (inG) return res.status(409).json({ error: 'Bạn đã thuộc một Bang Hội khác!' });
  const dup = db.prepare('SELECT id FROM guilds WHERE name = ?').get(name);
  if (dup) return res.status(409).json({ error: 'Tên Bang Hội đã tồn tại!' });
  const info = db.prepare('INSERT INTO guilds (name, leader_id) VALUES (?, ?)').run(name, req.user.id);
  db.prepare('INSERT INTO guild_members (user_id, guild_id, role) VALUES (?, ?, ?)').run(req.user.id, Number(info.lastInsertRowid), 'leader');
  io.emit('world:notice', { text: `🏰 [BANG HỘI] Bang Hội [${name}] vừa được thành lập trên Hoang Nguyên!` });
  res.json({ ok: true, guildId: Number(info.lastInsertRowid) });
});

app.post('/api/guild/join', authRequired, (req, res) => {
  const guildId = parseInt(req.body.guildId, 10);
  const inG = db.prepare('SELECT guild_id FROM guild_members WHERE user_id = ?').get(req.user.id);
  if (inG) return res.status(409).json({ error: 'Bạn đã ở trong Bang Hội rồi!' });
  const g = db.prepare('SELECT id, name FROM guilds WHERE id = ?').get(guildId);
  if (!g) return res.status(404).json({ error: 'Không tìm thấy Bang Hội!' });
  db.prepare('INSERT INTO guild_members (user_id, guild_id, role) VALUES (?, ?, ?)').run(req.user.id, g.id, 'member');
  res.json({ ok: true, name: g.name });
});

app.post('/api/guild/leave', authRequired, (req, res) => {
  db.prepare('DELETE FROM guild_members WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

app.post('/api/guild/donate', authRequired, (req, res) => {
  const silver = Math.max(10, Math.min(500, parseInt(req.body.silver, 10) || 50));
  const mem = db.prepare('SELECT guild_id FROM guild_members WHERE user_id = ?').get(req.user.id);
  if (!mem) return res.status(400).json({ error: 'Bạn chưa gia nhập Bang Hội!' });
  db.prepare('UPDATE guild_members SET contrib = contrib + ? WHERE user_id = ?').run(silver, req.user.id);
  const g = db.prepare('SELECT id, level, exp FROM guilds WHERE id = ?').get(mem.guild_id);
  let newExp = (g.exp || 0) + silver;
  let newLv = g.level || 1;
  while (newExp >= newLv * 300 && newLv < 10) { newExp -= newLv * 300; newLv++; }
  db.prepare('UPDATE guilds SET level = ?, exp = ? WHERE id = ?').run(newLv, newExp, g.id);
  res.json({ ok: true, level: newLv, exp: newExp });
});

app.post('/api/guild/boss/attack', authRequired, (req, res) => {
  const dmg = Math.max(10, Math.min(6000, Math.round(Number(req.body.damage) || 0)));
  const mem = db.prepare('SELECT guild_id FROM guild_members WHERE user_id = ?').get(req.user.id);
  if (!mem) return res.status(400).json({ error: 'Bạn chưa gia nhập Bang Hội!' });
  const g = db.prepare('SELECT * FROM guilds WHERE id = ?').get(mem.guild_id);
  if (!g) return res.status(404).json({ error: 'Không tìm thấy Bang Hội!' });
  let curHp = Math.max(0, g.boss_hp - dmg);
  let killed = false;
  if (curHp <= 0) {
    killed = true;
    const nextMax = Math.round(g.boss_max_hp * 1.25);
    db.prepare('UPDATE guilds SET boss_hp = ?, boss_max_hp = ?, exp = exp + 150 WHERE id = ?').run(nextMax, nextMax, g.id);
    const allMems = db.prepare('SELECT user_id FROM guild_members WHERE guild_id = ?').all(g.id);
    const stmt = db.prepare('INSERT INTO mailbox (user_id, title, body, reward_json) VALUES (?, ?, ?, ?)');
    allMems.forEach(m => {
      stmt.run(m.user_id, `🐉 Thưởng Hạ Boss Bang [${g.name}]`, 'Bang Hội của bạn vừa hạ gục Boss Bang! Nhận thưởng chia đều:', JSON.stringify({ silver: 150, matId: 'mana_core', matQty: 1, tickets: 1 }));
    });
    io.emit('world:notice', { text: `🏰 [BOSS BANG HỘI] Bang [${g.name}] vừa hạ gục Boss Bang và phát thưởng vào Hòm Thư cho toàn bộ thành viên!` });
  } else {
    db.prepare('UPDATE guilds SET boss_hp = ? WHERE id = ?').run(curHp, g.id);
  }
  db.prepare('UPDATE guild_members SET contrib = contrib + ? WHERE user_id = ?').run(Math.round(dmg / 10), req.user.id);
  res.json({ ok: true, killed, bossHp: killed ? Math.round(g.boss_max_hp * 1.25) : curHp });
});

app.get('/api/mail', authRequired, (req, res) => {
  const mails = db.prepare(`
    SELECT id, title, body, reward_json, claimed, created_at
    FROM mailbox WHERE user_id = ? ORDER BY id DESC LIMIT 30
  `).all(req.user.id).map(m => ({ ...m, reward: JSON.parse(m.reward_json || '{}') }));
  res.json({ mails });
});

app.post('/api/mail/claim', authRequired, (req, res) => {
  const mailId = parseInt(req.body.mailId, 10);
  const m = db.prepare('SELECT * FROM mailbox WHERE id = ? AND user_id = ? AND claimed = 0').get(mailId, req.user.id);
  if (!m) return res.status(404).json({ error: 'Thư không tồn tại hoặc đã nhận thưởng!' });
  db.prepare('UPDATE mailbox SET claimed = 1 WHERE id = ?').run(mailId);
  res.json({ ok: true, reward: JSON.parse(m.reward_json || '{}') });
});

// ==================== 8. API THẾ GIỚI CHUNG & SOCKET.IO REALTIME ====================
let onlineUsers = 0;

app.get('/api/world', (req, res) => {
  const chat = db.prepare(`
    SELECT id, sender_name, race, loc, message, created_at
    FROM world_chat
    ORDER BY id DESC
    LIMIT 40
  `).all().reverse();
  res.json({
    globalCrisis: getGlobalWorldState(),
    onlineCount: onlineUsers,
    chat
  });
});

io.on('connection', (socket) => {
  onlineUsers++;
  io.emit('online:count', onlineUsers);
  socket.emit('world:crisis', getGlobalWorldState());
  socket.emit('worldboss:update', formatWorldBossPublic(getWorldBossState()));

  socket.on('chat:send', (payload) => {
    const cookies = parseCookies(socket.handshake.headers?.cookie);
    const rawToken = cookies.hnlg_sid || String(payload?.token || '');
    const msg = String(payload?.message || '').trim().slice(0, 220);
    if (!rawToken || !msg) return;
    const user = findUserByRawToken(rawToken);
    if (!user) return;
    const senderName = String(payload?.charName || 'Lữ Khách').slice(0, 32);
    const race = String(payload?.race || 'human');
    const loc = String(payload?.loc || 'frontier');

    const info = db.prepare(`
      INSERT INTO world_chat (user_id, sender_name, race, loc, message)
      VALUES (?, ?, ?, ?, ?)
    `).run(user.id, senderName, race, loc, msg);

    io.emit('chat:new', {
      id: Number(info.lastInsertRowid),
      sender_name: senderName,
      race,
      loc,
      message: msg,
      created_at: new Date().toISOString()
    });
  });

  socket.on('disconnect', () => {
    onlineUsers = Math.max(0, onlineUsers - 1);
    io.emit('online:count', onlineUsers);
  });
});

// Xoay vòng Biến Động Thế Giới chung mỗi 15 phút
setInterval(() => {
  const next = rotateGlobalCrisis();
  io.emit('world:crisis', next);
  io.emit('world:notice', { text: `[BIẾN ĐỘNG TOÀN SERVER] ${next.crisis.name} vừa bùng phát tại vùng ${next.region}!` });
}, 15 * 60 * 1000);

// ==================== 7E. API SÒNG BẠC ONLINE ĐẤU VỚI BẠN BÈ (XÌ DÁCH & TAY ĐÔI PVP) ====================
function serverDealXiDachHand() {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const deck = [];
  for (const s of suits) for (const r of ranks) deck.push({ r, s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  const evalHand = (cards) => {
    const isTen = (r) => ['10', 'J', 'Q', 'K'].includes(r);
    if (cards.length === 2 && cards[0].r === 'A' && cards[1].r === 'A') return { pts: 21, rank: 5, label: 'XÌ BÀNG (AA)' };
    if (cards.length === 2 && ((cards[0].r === 'A' && isTen(cards[1].r)) || (cards[1].r === 'A' && isTen(cards[0].r)))) return { pts: 21, rank: 4, label: 'XÌ DÁCH' };
    let base = 0, aces = 0;
    for (const c of cards) { if (c.r === 'A') aces++; else if (isTen(c.r)) base += 10; else base += parseInt(c.r, 10); }
    let best = base + aces;
    if (aces > 0) {
      const choices = cards.length === 2 ? [11, 10, 1] : [10, 1];
      let poss = [base];
      for (let a = 0; a < aces; a++) { const nx = []; for (const p of poss) for (const v of choices) nx.push(p + v); poss = [...new Set(nx)]; }
      const valid = poss.filter(v => v <= 21);
      best = valid.length ? Math.max(...valid) : Math.min(...poss);
    }
    if (best > 21) return { pts: best, rank: 0, label: `QUẮC (${best})` };
    if (cards.length >= 5) return { pts: best, rank: 3, label: `NGŨ LINH (${best})` };
    return { pts: best, rank: 2, label: `${best} điểm` };
  };
  const drawFor = () => {
    const cards = [deck.pop(), deck.pop()];
    let ev = evalHand(cards);
    while (ev.rank === 2 && ev.pts < 16 && cards.length < 5) { cards.push(deck.pop()); ev = evalHand(cards); }
    return { cards, ev };
  };
  return { host: drawFor(), guest: drawFor() };
}

app.get('/api/casino/rooms', authRequired, (req, res) => {
  const openRooms = db.prepare(`
    SELECT id, host_id, host_name, target_username, game_type, bet_silver, status, created_at
    FROM casino_rooms
    WHERE status = 'open' AND (target_username = '' OR target_username = ? OR host_id = ?)
    ORDER BY id DESC LIMIT 30
  `).all(req.user.username, req.user.id);

  const recent = db.prepare(`
    SELECT id, host_name, guest_name, game_type, bet_silver, result_json, created_at
    FROM casino_rooms
    WHERE status = 'done' AND (host_id = ? OR guest_id = ?)
    ORDER BY id DESC LIMIT 12
  `).all(req.user.id, req.user.id);

  res.json({ openRooms, recent, pendingSilver: req.user.pending_silver || 0 });
});

app.post('/api/casino/rooms', authRequired, (req, res) => {
  const gameType = req.body.gameType === 'duel' ? 'duel' : 'xidach';
  const betSilver = Math.max(5, Math.min(500, parseInt(req.body.betSilver, 10) || 20));
  const targetUsername = String(req.body.targetUsername || '').trim().slice(0, 24);
  const hostName = String(req.body.charName || req.user.username).slice(0, 32);

  if (targetUsername && targetUsername.toLowerCase() === req.user.username.toLowerCase()) {
    return res.status(400).json({ error: 'Không thể tự mời chính mình!' });
  }
  const info = db.prepare(`
    INSERT INTO casino_rooms (host_id, host_name, target_username, game_type, bet_silver)
    VALUES (?, ?, ?, ?, ?)
  `).run(req.user.id, hostName, targetUsername, gameType, betSilver);

  io.emit('casino:update');
  res.json({ ok: true, id: Number(info.lastInsertRowid) });
});

app.post('/api/casino/rooms/:id/join', authRequired, (req, res) => {
  const roomId = parseInt(req.params.id, 10);
  const guestName = String(req.body.charName || req.user.username).slice(0, 32);
  db.exec('BEGIN IMMEDIATE');
  try {
    const rm = db.prepare(`SELECT * FROM casino_rooms WHERE id = ? AND status = 'open'`).get(roomId);
    if (!rm) { db.exec('ROLLBACK'); return res.status(404).json({ error: 'Bàn đã có người vào hoặc đã hủy!' }); }
    if (rm.host_id === req.user.id) { db.exec('ROLLBACK'); return res.status(400).json({ error: 'Bạn là chủ bàn này!' }); }
    if (rm.target_username && rm.target_username.toLowerCase() !== req.user.username.toLowerCase()) {
      db.exec('ROLLBACK'); return res.status(403).json({ error: `Bàn này mời riêng @${rm.target_username}!` });
    }

    const rake = Math.max(1, Math.floor(rm.bet_silver * 0.05));
    let winner = 'draw', summary = '';
    let detail = {};
    if (rm.game_type === 'xidach') {
      const dealt = serverDealXiDachHand();
      const h = dealt.host.ev, g = dealt.guest.ev;
      if (h.rank > g.rank || (h.rank === g.rank && h.pts > g.pts)) winner = 'host';
      else if (g.rank > h.rank || (g.rank === h.rank && g.pts > h.pts)) winner = 'guest';
      else winner = 'draw';
      detail = { hostCards: dealt.host.cards, hostLabel: h.label, guestCards: dealt.guest.cards, guestLabel: g.label };
      summary = `${rm.host_name} (${h.label}) vs ${guestName} (${g.label})`;
    } else {
      const hp = Math.floor(Math.random() * 83) + 18;
      const gp = Math.floor(Math.random() * 83) + 18;
      winner = hp > gp ? 'host' : gp > hp ? 'guest' : 'draw';
      detail = { hostPower: hp, guestPower: gp };
      summary = `${rm.host_name} (Lực ${hp}) vs ${guestName} (Lực ${gp})`;
    }

    const winPayout = rm.bet_silver * 2 - rake;
    let guestClientPayout = 0;
    if (winner === 'host') {
      db.prepare(`UPDATE users SET pending_silver = pending_silver + ? WHERE id = ?`).run(winPayout, rm.host_id);
    } else if (winner === 'guest') {
      guestClientPayout = winPayout;
    } else {
      db.prepare(`UPDATE users SET pending_silver = pending_silver + ? WHERE id = ?`).run(rm.bet_silver, rm.host_id);
      guestClientPayout = rm.bet_silver;
    }

    const resultObj = { winner, rake, winPayout, summary, detail };
    db.prepare(`UPDATE casino_rooms SET status = 'done', guest_id = ?, guest_name = ?, result_json = ? WHERE id = ?`).run(
      req.user.id, guestName, JSON.stringify(resultObj), roomId
    );
    db.exec('COMMIT');

    io.emit('casino:update');
    io.emit('world:notice', { text: `[Sòng Bạc Online] ${summary} — ${winner === 'draw' ? 'Hòa hoàn cược!' : (winner === 'host' ? rm.host_name : guestName) + ' thắng ' + winPayout + ' Bạc!'}` });
    res.json({ ok: true, result: resultObj, guestClientPayout, betSilver: rm.bet_silver });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: 'Lỗi xử lý ván Sòng Bạc Online!' });
  }
});

app.post('/api/casino/rooms/:id/cancel', authRequired, (req, res) => {
  const roomId = parseInt(req.params.id, 10);
  const rm = db.prepare(`SELECT * FROM casino_rooms WHERE id = ? AND host_id = ? AND status = 'open'`).get(roomId, req.user.id);
  if (!rm) return res.status(404).json({ error: 'Không tìm thấy bàn đang mở của bạn!' });
  const upd = db.prepare(`UPDATE casino_rooms SET status = 'cancelled' WHERE id = ? AND status = 'open'`).run(roomId);
  if (upd.changes === 0) return res.status(409).json({ error: 'Bàn vừa có người vào!' });
  io.emit('casino:update');
  res.json({ ok: true, refund: rm.bet_silver });
});

function startServer(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      console.log(`Hoang Nguyen Liet Gioi Online Server running at http://localhost:${actualPort}`);
      resolve({ server, port: actualPort });
    });
  });
}

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Hoang Nguyen Liet Gioi Online Server running at http://localhost:${PORT}`);
  });
}

module.exports = { startServer, server };
