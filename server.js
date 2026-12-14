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
  CREATE TABLE IF NOT EXISTS giftcodes (
    code TEXT PRIMARY KEY COLLATE NOCASE,
    silver INTEGER NOT NULL DEFAULT 0,
    tickets INTEGER NOT NULL DEFAULT 0,
    mat_id TEXT NOT NULL DEFAULT '',
    mat_qty INTEGER NOT NULL DEFAULT 0,
    max_uses INTEGER NOT NULL DEFAULT 100,
    used_count INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS giftcode_claims (
    code TEXT NOT NULL COLLATE NOCASE,
    user_id INTEGER NOT NULL,
    claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (code, user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS skins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cost INTEGER NOT NULL DEFAULT 50,
    race_id TEXT NOT NULL DEFAULT 'all',
    color TEXT NOT NULL DEFAULT '#fbbf24',
    glow TEXT NOT NULL DEFAULT '',
    css_filter TEXT NOT NULL DEFAULT '',
    canvas_filter TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    portrait_data TEXT NOT NULL DEFAULT '',
    sprite_data TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Nâng cấp an toàn cột role cho database cũ
try { db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'`); } catch (_) {}
try { db.exec(`ALTER TABLE users ADD COLUMN pending_admin_patch TEXT NOT NULL DEFAULT ''`); } catch (_) {}
try { db.exec(`ALTER TABLE users ADD COLUMN friend_code TEXT NOT NULL DEFAULT ''`); } catch (_) {}
try { db.exec(`ALTER TABLE saves ADD COLUMN save_version INTEGER NOT NULL DEFAULT 1`); } catch (_) {}
try { db.exec(`ALTER TABLE world_chat ADD COLUMN account_name TEXT NOT NULL DEFAULT ''`); } catch (_) {}

function queryWorldChat(limit = 60, afterId = 0) {
  const lim = Math.max(1, Math.min(100, Number(limit) || 60));
  const aid = Math.max(0, Number(afterId) || 0);
  if (aid > 0) {
    return db.prepare(`
      SELECT wc.id, wc.user_id,
             COALESCE(NULLIF(wc.account_name, ''), u.username, '') AS account_name,
             wc.sender_name, wc.race, wc.loc, wc.message, wc.created_at
      FROM world_chat wc
      LEFT JOIN users u ON u.id = wc.user_id
      WHERE wc.id > ?
      ORDER BY wc.id ASC LIMIT ?
    `).all(aid, lim);
  }
  return db.prepare(`
    SELECT wc.id, wc.user_id,
           COALESCE(NULLIF(wc.account_name, ''), u.username, '') AS account_name,
           wc.sender_name, wc.race, wc.loc, wc.message, wc.created_at
    FROM world_chat wc
    LEFT JOIN users u ON u.id = wc.user_id
    ORDER BY wc.id DESC LIMIT ?
  `).all(lim).reverse();
}
db.exec(`
  CREATE TABLE IF NOT EXISTS save_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    save_version INTEGER NOT NULL DEFAULT 1,
    char_name TEXT NOT NULL DEFAULT '',
    total_lv INTEGER NOT NULL DEFAULT 15,
    save_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_save_backups_user ON save_backups(user_id, id DESC);
  CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_user_id INTEGER NOT NULL,
    admin_username TEXT NOT NULL,
    action TEXT NOT NULL,
    target_user_id INTEGER,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const _rateBuckets = new Map();
function checkRateBucket(key, maxCount, windowMs, res, errMsg = 'Thao tác quá nhanh, vui lòng thử lại sau vài giây!') {
  const now = Date.now();
  let arr = _rateBuckets.get(key) || [];
  arr = arr.filter(t => now - t < windowMs);
  if (arr.length >= maxCount) {
    _rateBuckets.set(key, arr);
    res.status(429).json({ error: errMsg, code: 'RATE_LIMITED' });
    return false;
  }
  arr.push(now);
  _rateBuckets.set(key, arr);
  return true;
}

function logAdminAudit(req, action, targetUserId = null, detail = '') {
  try {
    db.prepare(`INSERT INTO admin_audit_logs (admin_user_id, admin_username, action, target_user_id, detail) VALUES (?, ?, ?, ?, ?)`).run(
      req.user?.id || 0,
      String(req.user?.username || 'admin'),
      String(action || ''),
      targetUserId ? Number(targetUserId) : null,
      String(detail || '').slice(0, 300)
    );
  } catch (_) {}
}
db.exec(`
  CREATE TABLE IF NOT EXISTS friend_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user_id INTEGER NOT NULL,
    to_user_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(from_user_id, to_user_id)
  );
  CREATE TABLE IF NOT EXISTS user_friends (
    user_id INTEGER NOT NULL,
    friend_user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(user_id, friend_user_id)
  );
  CREATE TABLE IF NOT EXISTS friend_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user_id INTEGER NOT NULL,
    to_user_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

function genServerFriendCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const seg = () => Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `HN-${seg()}-${seg()}`;
}

function ensureUserFriendCode(userId, preferredCode = '') {
  const row = db.prepare('SELECT friend_code FROM users WHERE id = ?').get(userId);
  if (row && row.friend_code && /^HN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(row.friend_code)) {
    return row.friend_code;
  }
  const pref = String(preferredCode || '').trim().toUpperCase();
  if (/^HN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(pref)) {
    const taken = db.prepare('SELECT id FROM users WHERE friend_code = ? AND id != ?').get(pref, userId);
    if (!taken) {
      db.prepare('UPDATE users SET friend_code = ? WHERE id = ?').run(pref, userId);
      return pref;
    }
  }
  for (let i = 0; i < 10; i++) {
    const c = genServerFriendCode();
    const taken = db.prepare('SELECT id FROM users WHERE friend_code = ?').get(c);
    if (!taken) {
      db.prepare('UPDATE users SET friend_code = ? WHERE id = ?').run(c, userId);
      return c;
    }
  }
  return genServerFriendCode();
}

function queuePendingAdminPatch(userId, patch) {
  const row = db.prepare('SELECT pending_admin_patch FROM users WHERE id = ?').get(userId);
  let cur = {};
  try { cur = row?.pending_admin_patch ? JSON.parse(row.pending_admin_patch) : {}; } catch (_) { cur = {}; }
  if (patch.addLevels > 0) cur.addLevels = (Number(cur.addLevels) || 0) + Number(patch.addLevels);
  if (patch.setChapter !== undefined && patch.setChapter !== null) cur.setChapter = Number(patch.setChapter);
  db.prepare('UPDATE users SET pending_admin_patch = ? WHERE id = ?').run(JSON.stringify(cur), userId);
}

function consumePendingAdminPatch(userId, saveObj) {
  const row = db.prepare('SELECT pending_admin_patch FROM users WHERE id = ?').get(userId);
  if (!row || !row.pending_admin_patch) return null;
  let patch = null;
  try { patch = JSON.parse(row.pending_admin_patch); } catch (_) { patch = null; }
  db.prepare(`UPDATE users SET pending_admin_patch = '' WHERE id = ?`).run(userId);
  if (!patch || (!patch.addLevels && !patch.setChapter)) return null;
  const applied = {};
  if (patch.addLevels > 0 && saveObj?.player?.skills && typeof saveObj.player.skills === 'object') {
    const skKeys = Object.keys(saveObj.player.skills);
    if (skKeys.length > 0) {
      for (let i = 0; i < patch.addLevels; i++) {
        const sk = saveObj.player.skills[skKeys[i % skKeys.length]];
        if (!sk) continue;
        sk.lv = (Number(sk.lv) || 1) + 1;
        if (sk.lv > (Number(sk.cap) || 20)) sk.cap = sk.lv;
      }
      applied.addLevels = patch.addLevels;
      applied.skills = saveObj.player.skills;
    }
  }
  if (patch.setChapter >= 1 && patch.setChapter <= 25) {
    saveObj.storyCh = patch.setChapter;
    if (!saveObj.world || typeof saveObj.world !== 'object') saveObj.world = {};
    if (patch.setChapter >= 4) saveObj.world.blackMarketUnlocked = true;
    if (patch.setChapter < 10) saveObj.storyDone = false;
    applied.setChapter = patch.setChapter;
    applied.storyCh = patch.setChapter;
  }
  return Object.keys(applied).length > 0 ? applied : null;
}
try { db.exec(`ALTER TABLE users ADD COLUMN starter_chest_claimed INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
try { db.exec(`ALTER TABLE users ADD COLUMN account_meta TEXT NOT NULL DEFAULT '{}'`); } catch (_) {}
try { db.exec(`ALTER TABLE guilds ADD COLUMN slogan TEXT NOT NULL DEFAULT 'Đoàn kết chinh phục Vết Nứt!'`); } catch (_) {}
try { db.exec(`ALTER TABLE guilds ADD COLUMN crest_json TEXT NOT NULL DEFAULT '{}'`); } catch (_) {}

const ADMIN_USER_SET = new Set(
  String(process.env.ADMIN_USERS || 'taolaadmin')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
);

// ==================== 1B. ĐỒNG BỘ CLOUD DB NGOÀI (SUPABASE) ====================
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = String(process.env.SUPABASE_SERVICE_KEY || '').trim();
const HAS_EXTERNAL_CLOUD = Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);

async function supabaseRequest(method, pathAndQuery, bodyObj = null, extraHeaders = {}) {
  if (!HAS_EXTERNAL_CLOUD) return null;
  const headers = {
    apikey: SUPABASE_SERVICE_KEY,
    ...(!SUPABASE_SERVICE_KEY.startsWith('sb_secret_') ? { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` } : {}),
    ...extraHeaders
  };
  const opts = { method, headers };
  if (bodyObj !== null) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(bodyObj);
  }
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, opts);
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`Supabase ${method} ${pathAndQuery} -> HTTP ${resp.status}: ${txt.slice(0, 180)}`);
  }
  if (resp.status === 204) return null;
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('application/json') ? resp.json() : null;
}

function cloudSyncUserById(userId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const u = db.prepare('SELECT id, username, pass_hash, role, pending_silver, starter_chest_claimed, account_meta, created_at FROM users WHERE id = ?').get(userId);
  if (!u) return;
  supabaseRequest('POST', 'hnlg_users?on_conflict=id', [u], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ user:', err.message));
}

function cloudSyncSaveByUserId(userId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const s = db.prepare('SELECT user_id, char_name, race, gender, day, kills, total_lv, story_ch, silver, loc, save_json, updated_at FROM saves WHERE user_id = ?').get(userId);
  if (!s) return;
  supabaseRequest('POST', 'hnlg_saves?on_conflict=user_id', [s], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ save:', err.message));
}

function cloudDeleteSaveByUserId(userId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  supabaseRequest('DELETE', `hnlg_saves?user_id=eq.${encodeURIComponent(userId)}`, null, { Prefer: 'return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi xóa save trên Cloud:', err.message));
}

function cloudSyncGiftcode(code) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const gc = db.prepare('SELECT code, silver, tickets, mat_id, mat_qty, max_uses, used_count, note, active, created_at FROM giftcodes WHERE code = ?').get(code);
  if (!gc) return;
  supabaseRequest('POST', 'hnlg_giftcodes?on_conflict=code', [gc], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ giftcode:', err.message));
}

function cloudSyncGiftcodeClaim(code, userId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const cl = db.prepare('SELECT code, user_id, claimed_at FROM giftcode_claims WHERE code = ? AND user_id = ?').get(code, userId);
  if (!cl) return;
  supabaseRequest('POST', 'hnlg_giftcode_claims?on_conflict=code,user_id', [cl], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ giftcode claim:', err.message));
}

function cloudSyncGuildById(guildId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const g = db.prepare('SELECT id, name, leader_id, level, exp, boss_hp, boss_max_hp, slogan, crest_json, created_at FROM guilds WHERE id = ?').get(guildId);
  if (!g) return;
  supabaseRequest('POST', 'hnlg_guilds?on_conflict=id', [g], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ guild:', err.message));
}

function cloudSyncGuildMember(userId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const m = db.prepare('SELECT user_id, guild_id, role, contrib, joined_at FROM guild_members WHERE user_id = ?').get(userId);
  if (!m) {
    supabaseRequest('DELETE', `hnlg_guild_members?user_id=eq.${encodeURIComponent(userId)}`, null, { Prefer: 'return=minimal' })
      .catch(err => console.warn('[CloudSync] Lỗi xóa guild member:', err.message));
    return;
  }
  supabaseRequest('POST', 'hnlg_guild_members?on_conflict=user_id', [m], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ guild member:', err.message));
}

function cloudSyncSkin(skinId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  const sk = db.prepare('SELECT id, name, cost, race_id, color, glow, css_filter, canvas_filter, description, portrait_data, sprite_data, active, created_at FROM skins WHERE id = ?').get(skinId);
  if (!sk) return;
  supabaseRequest('POST', 'hnlg_skins?on_conflict=id', [sk], { Prefer: 'resolution=merge-duplicates,return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi đồng bộ skin:', err.message));
}

function cloudDeleteSkin(skinId) {
  if (!HAS_EXTERNAL_CLOUD) return;
  supabaseRequest('DELETE', `hnlg_skins?id=eq.${encodeURIComponent(skinId)}`, null, { Prefer: 'return=minimal' })
    .catch(err => console.warn('[CloudSync] Lỗi xóa skin trên Cloud:', err.message));
}

async function restoreFromSupabaseOnBoot() {
  if (!HAS_EXTERNAL_CLOUD) return;
  try {
    const remoteUsers = await supabaseRequest('GET', 'hnlg_users?select=*&order=id.asc');
    if (Array.isArray(remoteUsers) && remoteUsers.length > 0) {
      const insUser = db.prepare(`
        INSERT INTO users (id, username, pass_hash, role, pending_silver, starter_chest_claimed, account_meta, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          username = excluded.username,
          pass_hash = excluded.pass_hash,
          role = excluded.role,
          pending_silver = excluded.pending_silver,
          starter_chest_claimed = MAX(users.starter_chest_claimed, excluded.starter_chest_claimed),
          account_meta = CASE WHEN length(excluded.account_meta) > 2 THEN excluded.account_meta ELSE users.account_meta END
      `);
      for (const u of remoteUsers) {
        if (!u || !u.id || !u.username || !u.pass_hash) continue;
        const metaStr = typeof u.account_meta === 'string' ? u.account_meta : JSON.stringify(u.account_meta || {});
        insUser.run(u.id, u.username, u.pass_hash, u.role || 'user', Number(u.pending_silver || 0), Number(u.starter_chest_claimed || 0), metaStr, u.created_at || new Date().toISOString());
      }
    }
    const remoteSaves = await supabaseRequest('GET', 'hnlg_saves?select=*&order=user_id.asc');
    if (Array.isArray(remoteSaves) && remoteSaves.length > 0) {
      const insSave = db.prepare(`
        INSERT INTO saves (user_id, char_name, race, gender, day, kills, total_lv, story_ch, silver, loc, save_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          updated_at = excluded.updated_at
      `);
      for (const s of remoteSaves) {
        if (!s || !s.user_id || !s.save_json) continue;
        insSave.run(
          s.user_id, s.char_name || '', s.race || 'human', s.gender || 'male',
          Number(s.day || 1), Number(s.kills || 0), Number(s.total_lv || 15),
          Number(s.story_ch || 1), Number(s.silver || 60), s.loc || 'frontier',
          s.save_json, s.updated_at || new Date().toISOString()
        );
      }
    }
    const remoteGiftcodes = await supabaseRequest('GET', 'hnlg_giftcodes?select=*');
    if (Array.isArray(remoteGiftcodes) && remoteGiftcodes.length > 0) {
      const insGc = db.prepare(`
        INSERT INTO giftcodes (code, silver, tickets, mat_id, mat_qty, max_uses, used_count, note, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET
          silver = excluded.silver,
          tickets = excluded.tickets,
          mat_id = excluded.mat_id,
          mat_qty = excluded.mat_qty,
          max_uses = excluded.max_uses,
          used_count = excluded.used_count,
          note = excluded.note,
          active = excluded.active
      `);
      for (const g of remoteGiftcodes) {
        if (!g || !g.code) continue;
        insGc.run(
          g.code, Number(g.silver || 0), Number(g.tickets || 0),
          g.mat_id || '', Number(g.mat_qty || 0), Number(g.max_uses || 100),
          Number(g.used_count || 0), g.note || '', Number(g.active ?? 1),
          g.created_at || new Date().toISOString()
        );
      }
    }
    const remoteClaims = await supabaseRequest('GET', 'hnlg_giftcode_claims?select=*');
    if (Array.isArray(remoteClaims) && remoteClaims.length > 0) {
      const insCl = db.prepare(`
        INSERT OR IGNORE INTO giftcode_claims (code, user_id, claimed_at) VALUES (?, ?, ?)
      `);
      for (const cl of remoteClaims) {
        if (!cl || !cl.code || !cl.user_id) continue;
        insCl.run(cl.code, cl.user_id, cl.claimed_at || new Date().toISOString());
      }
    }
    const remoteGuilds = await supabaseRequest('GET', 'hnlg_guilds?select=*&order=id.asc');
    if (Array.isArray(remoteGuilds) && remoteGuilds.length > 0) {
      const insG = db.prepare(`
        INSERT INTO guilds (id, name, leader_id, level, exp, boss_hp, boss_max_hp, slogan, crest_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, level = excluded.level, exp = excluded.exp,
          boss_hp = excluded.boss_hp, boss_max_hp = excluded.boss_max_hp,
          slogan = excluded.slogan, crest_json = excluded.crest_json
      `);
      for (const g of remoteGuilds) {
        if (!g || !g.id || !g.name) continue;
        insG.run(g.id, g.name, g.leader_id, Number(g.level||1), Number(g.exp||0), Number(g.boss_hp||12000), Number(g.boss_max_hp||12000), g.slogan||'', g.crest_json||'{}', g.created_at||new Date().toISOString());
      }
    }
    const remoteGMs = await supabaseRequest('GET', 'hnlg_guild_members?select=*');
    if (Array.isArray(remoteGMs) && remoteGMs.length > 0) {
      const insGM = db.prepare(`
        INSERT INTO guild_members (user_id, guild_id, role, contrib, joined_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET guild_id = excluded.guild_id, role = excluded.role, contrib = excluded.contrib
      `);
      for (const m of remoteGMs) {
        if (!m || !m.user_id || !m.guild_id) continue;
        insGM.run(m.user_id, m.guild_id, m.role||'member', Number(m.contrib||0), m.joined_at||new Date().toISOString());
      }
    }
    const remoteSkins = await supabaseRequest('GET', 'hnlg_skins?select=*');
    if (Array.isArray(remoteSkins) && remoteSkins.length > 0) {
      const insSk = db.prepare(`
        INSERT INTO skins (id, name, cost, race_id, color, glow, css_filter, canvas_filter, description, portrait_data, sprite_data, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, cost = excluded.cost, race_id = excluded.race_id,
          color = excluded.color, glow = excluded.glow, css_filter = excluded.css_filter,
          canvas_filter = excluded.canvas_filter, description = excluded.description,
          portrait_data = excluded.portrait_data, sprite_data = excluded.sprite_data,
          active = excluded.active
      `);
      for (const sk of remoteSkins) {
        if (!sk || !sk.id || !sk.name) continue;
        insSk.run(
          sk.id, sk.name, Number(sk.cost || 0), sk.race_id || 'all',
          sk.color || '#fbbf24', sk.glow || '', sk.css_filter || '', sk.canvas_filter || '',
          sk.description || '', sk.portrait_data || '', sk.sprite_data || '',
          Number(sk.active ?? 1), sk.created_at || new Date().toISOString()
        );
      }
    }
    console.log(`[CloudSync] Đã khôi phục ${remoteUsers?.length || 0} tài khoản & ${remoteSaves?.length || 0} bản lưu từ Supabase Cloud.`);
  } catch (err) {
    console.warn('[CloudSync] Không thể khôi phục từ Supabase lúc khởi động:', err.message);
  }
}

function isUserAdmin(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.username && ADMIN_USER_SET.has(String(user.username).toLowerCase())) return true;
  // Kiểm tra trong DB nếu đối tượng user không kèm cột role
  const row = db.prepare('SELECT role, username FROM users WHERE id = ?').get(user.id);
  if (!row) return false;
  return row.role === 'admin' || ADMIN_USER_SET.has(String(row.username || '').toLowerCase());
}

function getUserRole(user) {
  if (!user) return 'user';
  if (isUserAdmin(user)) return 'admin';
  if (user.role === 'development') return 'development';
  const row = db.prepare('SELECT role FROM users WHERE id = ?').get(user.id);
  return row?.role === 'development' ? 'development' : 'user';
}

function isUserDev(user) {
  return getUserRole(user) === 'development';
}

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

function ensureSeedAdminAccount() {
  const adminUser = String(process.env.ADMIN_USERNAME || 'taolaadmin').trim();
  const adminPass = String(process.env.ADMIN_PASSWORD || 'baongocdeptrai');
  if (!adminUser || !adminPass) return;
  const existing = db.prepare('SELECT id, role FROM users WHERE username = ?').get(adminUser);
  if (!existing) {
    const info = db.prepare('INSERT INTO users (username, pass_hash, role) VALUES (?, ?, ?)').run(
      adminUser, hashPassword(adminPass), 'admin'
    );
    cloudSyncUserById(Number(info.lastInsertRowid));
  } else if (existing.role !== 'admin') {
    db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).run(existing.id);
    cloudSyncUserById(existing.id);
  }
}
ensureSeedAdminAccount();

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

app.use(express.json({ limit: '6mb' }));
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
const sendCachedImg = (res, filePath) => {
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  return res.sendFile(filePath);
};
app.get('/icon.png', (req, res) => sendCachedImg(res, path.join(__dirname, 'icon.png')));
app.get('/icon.ico', (req, res) => sendCachedImg(res, path.join(__dirname, 'icon.ico')));
app.get('/logo.svg', (req, res) => sendCachedImg(res, path.join(__dirname, 'logo.svg')));
app.get('/world_map.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'world_map.jpg')));
app.get('/map.png', (req, res) => {
  const mp = path.join(__dirname, 'map.png');
  return sendCachedImg(res, fs.existsSync(mp) ? mp : path.join(__dirname, 'world_map.jpg'));
});
app.get('/town_map.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'town_map.jpg')));
app.get('/town_mistwood.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'town_mistwood.jpg')));
app.get('/town_volcano.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'town_volcano.jpg')));
app.get('/town_abyss.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'town_abyss.jpg')));
app.get('/town_ashswamp.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'town_ashswamp.jpg')));
app.get('/town_portcity.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'town_portcity.jpg')));
app.get('/house_interior.jpg', (req, res) => sendCachedImg(res, path.join(__dirname, 'house_interior.jpg')));
app.get('/health', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true, db: 'ok', uptimeSec: Math.round(process.uptime()), onlineUsers, ts: new Date().toISOString() });
  } catch (e) {
    res.status(503).json({ ok: false, db: 'error', error: 'Database unavailable' });
  }
});

app.get('/sprites_bundle.js', (req, res) => {
  const fp = path.join(__dirname, 'sprites_bundle.js');
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.type('application/javascript; charset=utf-8');
  return res.sendFile(fp);
});
// Tự động tìm ảnh trong assets/sprites/, sprites/ hoặc thư mục gốc (phòng trường hợp kéo-thả sai thư mục trên GitHub)
app.get('/assets/sprites/:file', (req, res, next) => {
  const safeName = path.basename(String(req.params.file || ''));
  if (!safeName || !/\.(png|jpg|jpeg|webp|svg|gif)$/i.test(safeName)) return next();
  const candidates = [
    path.join(__dirname, 'assets', 'sprites', safeName),
    path.join(__dirname, 'sprites', safeName),
    path.join(__dirname, safeName)
  ];
  for (const fp of candidates) {
    if (fs.existsSync(fp)) return sendCachedImg(res, fp);
  }
  return res.status(404).end();
});
app.use('/assets', express.static(path.join(__dirname, 'assets'), { maxAge: '7d' }));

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

function adminRequired(req, res, next) {
  if (!req.user || !isUserAdmin(req.user)) {
    return res.status(403).json({ error: 'Truy cập bị từ chối! Chỉ Admin mới có quyền vào mục này.' });
  }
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
  const initRole = ADMIN_USER_SET.has(username.toLowerCase()) ? 'admin' : 'user';
  const regInfo = db.prepare('INSERT INTO users (username, pass_hash, token, role) VALUES (?, ?, ?, ?)').run(
    username, hashPassword(password), hashToken(rawToken), initRole
  );
  const newUserId = Number(regInfo.lastInsertRowid);
  cloudSyncUserById(newUserId);
  db.prepare(`INSERT INTO mailbox (user_id, title, body, reward_json) VALUES (?, ?, ?, ?)`).run(
    newUserId,
    '🎁 Tiếp Tế Khởi Hành',
    'Chào mừng bạn bước vào Hoang Nguyên Liệt Giới Online! Mang theo chút bạc lẻ làm lộ phí.',
    JSON.stringify({ silver: 25 })
  );
  setSessionCookie(req, res, rawToken);
  const isDesktop = req.headers['x-client-mode'] === 'desktop';
  res.json({
    ok: true,
    maskedAccount: maskAccountName(username),
    isAdmin: initRole === 'admin',
    starterChestClaimed: false,
    hasSave: false,
    pendingSilver: 0,
    ...(isDesktop ? { token: rawToken } : {})
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT id, username, pass_hash, pending_silver, created_at, role, starter_chest_claimed, account_meta FROM users WHERE username = ?').get(username);
  if (!user || !verifyPassword(password, user.pass_hash)) {
    return res.status(401).json({ error: 'Sai tên tài khoản hoặc mật khẩu!' });
  }
  const rawToken = genToken();
  db.prepare('UPDATE users SET token = ? WHERE id = ?').run(hashToken(rawToken), user.id);
  const save = db.prepare('SELECT char_name, race, day, total_lv, story_ch, silver, save_version, updated_at FROM saves WHERE user_id = ?').get(user.id);
  setSessionCookie(req, res, rawToken);
  const isDesktop = req.headers['x-client-mode'] === 'desktop';
  res.json({
    ok: true,
    userId: user.id,
    maskedAccount: maskAccountName(user.username),
    role: getUserRole(user),
    isAdmin: isUserAdmin(user),
    isDev: isUserDev(user),
    starterChestClaimed: Boolean(user.starter_chest_claimed),
    accountMeta: parseAccountMeta(user.account_meta),
    createdAt: user.created_at || '',
    charName: save?.char_name || '',
    hasSave: !!save,
    saveMeta: save || null,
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
  cloudSyncUserById(req.user.id);
  setSessionCookie(req, res, newToken);
  const isDesktop = req.headers['x-client-mode'] === 'desktop';
  res.json({ ok: true, ...(isDesktop ? { token: newToken } : {}) });
});

app.get('/api/auth/me', authRequired, (req, res) => {
  const uRow = db.prepare('SELECT created_at, role, username, starter_chest_claimed, account_meta FROM users WHERE id = ?').get(req.user.id);
  const save = db.prepare('SELECT char_name, race, day, total_lv, story_ch, silver, save_version, updated_at FROM saves WHERE user_id = ?').get(req.user.id);
  const uObj = { id: req.user.id, role: uRow?.role, username: uRow?.username };
  res.json({
    userId: req.user.id,
    maskedAccount: maskAccountName(req.user.username),
    role: getUserRole(uObj),
    isAdmin: isUserAdmin(uObj),
    isDev: isUserDev(uObj),
    starterChestClaimed: Boolean(uRow?.starter_chest_claimed),
    accountMeta: parseAccountMeta(uRow?.account_meta),
    createdAt: uRow?.created_at || '',
    charName: save?.char_name || '',
    hasSave: !!save,
    pendingSilver: req.user.pending_silver || 0,
    saveMeta: save || null
  });
});

function parseAccountMeta(raw) {
  let obj = {};
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw && typeof raw === 'object' ? raw : {});
  } catch (_) { obj = {}; }
  const ownedSkins = Array.isArray(obj.ownedSkins) ? Array.from(new Set(['skin_default', ...obj.ownedSkins.map(String)])) : ['skin_default'];
  const ownedTitles = Array.isArray(obj.ownedTitles) ? Array.from(new Set(['title_wanderer', ...obj.ownedTitles.map(String)])) : ['title_wanderer'];
  const ownedPerks = Array.isArray(obj.ownedPerks) ? Array.from(new Set(obj.ownedPerks.map(String))) : [];
  const ownedCosmetics = Array.isArray(obj.ownedCosmetics) ? Array.from(new Set(obj.ownedCosmetics.map(String))) : [];
  const eqCosRaw = (obj.equippedCosmetics && typeof obj.equippedCosmetics === 'object') ? obj.equippedCosmetics : {};
  const equippedCosmetics = {};
  ['weaponSkin','skillFx','entryFx','deathFx','petLook','uiTheme'].forEach(k => {
    if (eqCosRaw[k] && ownedCosmetics.includes(String(eqCosRaw[k]))) equippedCosmetics[k] = String(eqCosRaw[k]);
  });
  const emeraldLots = Array.isArray(obj.emeraldLots)
    ? obj.emeraldLots
        .filter(l => l && Number(l.amount) > 0 && l.fromRunId)
        .slice(-200)
        .map(l => ({
          lotId: String(l.lotId || ('lot_' + Math.random().toString(36).slice(2, 8))).slice(0, 40),
          amount: Math.max(0, Math.min(999999, Math.floor(Number(l.amount)))),
          fromRunId: String(l.fromRunId).slice(0, 40),
          createdAt: String(l.createdAt || '').slice(0, 32)
        }))
        .filter(l => l.amount > 0)
    : [];
  const txHistory = Array.isArray(obj.txHistory)
    ? obj.txHistory.slice(0, 80).map(t => ({
        id: String(t.id || '').slice(0, 40),
        ts: String(t.ts || '').slice(0, 32),
        currency: String(t.currency || 'silver').slice(0, 16),
        amount: Math.round(Number(t.amount || 0)),
        place: String(t.place || '').slice(0, 60),
        runId: String(t.runId || '').slice(0, 40),
        detail: String(t.detail || '').slice(0, 160)
      }))
    : [];
  const upg = (obj.metaUpgrades && typeof obj.metaUpgrades === 'object') ? obj.metaUpgrades : {};
  const st = (obj.stats && typeof obj.stats === 'object') ? obj.stats : {};
  return {
    ownedSkins,
    equippedSkin: ownedSkins.includes(obj.equippedSkin) ? obj.equippedSkin : 'skin_default',
    ownedTitles,
    equippedTitle: ownedTitles.includes(obj.equippedTitle) ? obj.equippedTitle : 'title_wanderer',
    ownedPerks,
    ownedCosmetics,
    equippedCosmetics,
    emeraldLots,
    txHistory,
    soulShards: Math.max(0, Math.min(999999, Math.round(Number(obj.soulShards !== undefined ? obj.soulShards : 0)))),
    metaUpgrades: {
      hp: Math.max(0, Math.min(5, Math.round(Number(upg.hp || 0)))),
      sta: Math.max(0, Math.min(5, Math.round(Number(upg.sta || 0)))),
      silver: Math.max(0, Math.min(5, Math.round(Number(upg.silver || 0)))),
      exp: Math.max(0, Math.min(5, Math.round(Number(upg.exp || 0))))
    },
    stats: {
      runs: Math.max(0, Math.round(Number(st.runs || 0))),
      deaths: Math.max(0, Math.round(Number(st.deaths || 0))),
      bestDay: Math.max(1, Math.round(Number(st.bestDay || 1))),
      totalKills: Math.max(0, Math.round(Number(st.totalKills || 0)))
    },
    updatedAt: obj.updatedAt || new Date().toISOString()
  };
}

app.get('/api/account/meta', authRequired, (req, res) => {
  const row = db.prepare('SELECT account_meta FROM users WHERE id = ?').get(req.user.id);
  res.json({ ok: true, accountMeta: parseAccountMeta(row?.account_meta), cloudActive: HAS_EXTERNAL_CLOUD });
});

app.post('/api/account/meta', authRequired, (req, res) => {
  const incoming = req.body?.accountMeta;
  if (!incoming || typeof incoming !== 'object') {
    return res.status(400).json({ error: 'Dữ liệu tài khoản không hợp lệ!' });
  }
  const clean = parseAccountMeta(incoming);
  clean.updatedAt = new Date().toISOString();
  db.prepare('UPDATE users SET account_meta = ? WHERE id = ?').run(JSON.stringify(clean), req.user.id);
  cloudSyncUserById(req.user.id);
  res.json({ ok: true, accountMeta: clean, cloudActive: HAS_EXTERNAL_CLOUD });
});

app.post('/api/account/password', authRequired, (req, res) => {
  const oldPass = String(req.body?.oldPassword || '');
  const newPass = String(req.body?.newPassword || '');
  if (newPass.length < 4 || newPass.length > 64) {
    return res.status(400).json({ error: 'Mật khẩu mới phải từ 4 đến 64 ký tự!' });
  }
  const u = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(req.user.id);
  if (!u || !verifyPassword(oldPass, u.pass_hash)) {
    return res.status(401).json({ error: 'Mật khẩu hiện tại không đúng!' });
  }
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(newPass), req.user.id);
  cloudSyncUserById(req.user.id);
  res.json({ ok: true, message: 'Đã đổi mật khẩu & đồng bộ Cloud thành công!' });
});

app.post('/api/starter-chest/claim', authRequired, (req, res) => {
  const row = db.prepare('SELECT starter_chest_claimed FROM users WHERE id = ?').get(req.user.id);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy tài khoản!' });
  if (Number(row.starter_chest_claimed) === 1) {
    return res.status(409).json({ error: 'Tài khoản này đã mở Rương Tân Thủ rồi! Mỗi tài khoản chỉ được mở 1 lần duy nhất.' });
  }
  const upd = db.prepare('UPDATE users SET starter_chest_claimed = 1 WHERE id = ? AND starter_chest_claimed = 0').run(req.user.id);
  if (!upd.changes) {
    return res.status(409).json({ error: 'Tài khoản này đã mở Rương Tân Thủ rồi!' });
  }
  cloudSyncUserById(req.user.id);
  res.json({ ok: true, starterChestClaimed: true });
});

// ==================== 5B. API QUẢN TRỊ ADMIN (CHỈ ADMIN ĐƯỢC PHÉP TRUY CẬP) ====================
app.get('/api/admin/overview', authRequired, adminRequired, (req, res) => {
  const dbPath = path.join(DATA_DIR, 'hoang_nguyen.db');
  let dbSizeBytes = 0;
  try { dbSizeBytes = fs.statSync(dbPath).size; } catch (_) {}

  const users = db.prepare(`
    SELECT u.id, u.username, u.role, u.pending_silver, u.created_at,
           s.char_name, s.race, s.day, s.total_lv, s.story_ch, s.silver, s.loc, s.updated_at AS save_updated_at
    FROM users u
    LEFT JOIN saves s ON s.user_id = u.id
    ORDER BY u.id ASC
    LIMIT 200
  `).all();

  const stats = {
    dbPath,
    dbSizeKB: Math.round(dbSizeBytes / 1024),
    hasExternalCloud: HAS_EXTERNAL_CLOUD,
    cloudMode: HAS_EXTERNAL_CLOUD
      ? `Supabase Cloud (${SUPABASE_URL.replace(/^https?:\/\//, '')})`
      : 'SQLite Local (Chưa gắn SUPABASE_URL — dữ liệu sẽ mất nếu Render restart)',
    totalUsers: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
    totalSaves: db.prepare('SELECT COUNT(*) AS c FROM saves').get().c,
    totalGuilds: db.prepare('SELECT COUNT(*) AS c FROM guilds').get().c,
    activeMarket: db.prepare(`SELECT COUNT(*) AS c FROM market_listings WHERE status = 'active'`).get().c,
    openCasino: db.prepare(`SELECT COUNT(*) AS c FROM casino_rooms WHERE status = 'open'`).get().c,
    onlineCount: onlineUsers
  };

  const giftcodes = db.prepare(`
    SELECT code, silver, tickets, mat_id, mat_qty, max_uses, used_count, note, active, created_at
    FROM giftcodes ORDER BY created_at DESC LIMIT 100
  `).all();

  const skins = db.prepare(`
    SELECT id, name, cost, race_id, color, glow, css_filter, canvas_filter, description, portrait_data, sprite_data, active, created_at
    FROM skins ORDER BY created_at DESC LIMIT 100
  `).all();

  res.json({ ok: true, stats, users, giftcodes, skins });
});

// Public: danh sách Skin đang mở bán trên máy chủ
app.get('/api/skins', (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, cost, race_id, color, glow, css_filter, canvas_filter, description, portrait_data, sprite_data, active, created_at
    FROM skins WHERE active = 1 ORDER BY created_at DESC LIMIT 100
  `).all();
  res.json({ ok: true, skins: rows });
});

function validateSkinImgUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > 2_500_000) return null;
  if (s.startsWith('data:image/') || s.startsWith('assets/') || s.startsWith('https://') || s.startsWith('http://')) {
    return s;
  }
  return null;
}

// Admin: Đăng Skin mới lên máy chủ (lưu SQLite + Supabase Cloud)
app.post('/api/admin/skins/create', authRequired, adminRequired, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (name.length < 2) return res.status(400).json({ error: 'Tên Skin cần ít nhất 2 ký tự!' });
  const cost = Math.max(0, Math.min(100000, parseInt(req.body.cost, 10) || 0));
  const raceId = String(req.body.raceId || 'all').trim().slice(0, 30) || 'all';
  const color = /^#[0-9a-fA-F]{3,8}$/.test(String(req.body.color || '').trim()) ? String(req.body.color).trim() : '#fbbf24';
  const glow = String(req.body.glow || '').trim().slice(0, 80);
  const cssFilter = String(req.body.cssFilter || '').trim().slice(0, 180);
  const canvasFilter = String(req.body.canvasFilter || '').trim().slice(0, 180);
  const desc = String(req.body.desc || '').trim().slice(0, 160);
  const portraitData = validateSkinImgUrl(req.body.portraitData);
  const spriteData = validateSkinImgUrl(req.body.spriteData);
  if (portraitData === null || spriteData === null) {
    return res.status(400).json({ error: 'Ảnh Skin không hợp lệ hoặc quá dung lượng cho phép (tối đa ~2MB/ảnh)!' });
  }
  if (!portraitData && !spriteData && !cssFilter) {
    return res.status(400).json({ error: 'Cần tải lên ít nhất 1 ảnh Skin (Ảnh Đại Diện hoặc Sprite In-Game)!' });
  }
  const id = 'skin_' + Date.now().toString(36) + '_' + crypto.randomBytes(2).toString('hex');
  const createdAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO skins (id, name, cost, race_id, color, glow, css_filter, canvas_filter, description, portrait_data, sprite_data, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(id, name, cost, raceId, color, glow, cssFilter, canvasFilter, desc, portraitData, spriteData, createdAt);
  cloudSyncSkin(id);
  const skin = db.prepare('SELECT * FROM skins WHERE id = ?').get(id);
  io.emit('skins:updated');
  res.json({ ok: true, skin });
});

app.post('/api/admin/skins/toggle', authRequired, adminRequired, (req, res) => {
  const id = String(req.body.id || '').trim();
  const row = db.prepare('SELECT id, active FROM skins WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy Skin!' });
  const nextActive = row.active ? 0 : 1;
  db.prepare('UPDATE skins SET active = ? WHERE id = ?').run(nextActive, row.id);
  cloudSyncSkin(row.id);
  io.emit('skins:updated');
  res.json({ ok: true, id: row.id, active: nextActive });
});

app.post('/api/admin/skins/delete', authRequired, adminRequired, (req, res) => {
  const id = String(req.body.id || '').trim();
  const row = db.prepare('SELECT id FROM skins WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy Skin!' });
  db.prepare('DELETE FROM skins WHERE id = ?').run(row.id);
  cloudDeleteSkin(row.id);
  io.emit('skins:updated');
  res.json({ ok: true, id: row.id });
});

app.post('/api/admin/giftcode/create', authRequired, adminRequired, (req, res) => {
  let code = String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (!code) {
    code = 'HNLG-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  }
  if (code.length < 3 || code.length > 24) {
    return res.status(400).json({ error: 'Mã Giftcode cần từ 3–24 ký tự (chữ hoa, số, - hoặc _).' });
  }
  const silver = Math.max(0, Math.min(50000, parseInt(req.body.silver, 10) || 0));
  const tickets = Math.max(0, Math.min(200, parseInt(req.body.tickets, 10) || 0));
  const matId = String(req.body.matId || '').trim().slice(0, 40);
  const matQty = matId ? Math.max(0, Math.min(99, parseInt(req.body.matQty, 10) || 0)) : 0;
  const maxUses = Math.max(1, Math.min(100000, parseInt(req.body.maxUses, 10) || 100));
  const note = String(req.body.note || 'Quà Giftcode từ Admin').trim().slice(0, 100);
  if (silver === 0 && tickets === 0 && matQty === 0) {
    return res.status(400).json({ error: 'Giftcode phải có ít nhất 1 phần quà (Bạc / Vé Gacha / Nguyên liệu)!' });
  }
  const exists = db.prepare('SELECT code FROM giftcodes WHERE code = ?').get(code);
  if (exists) return res.status(409).json({ error: `Mã "${code}" đã tồn tại!` });

  db.prepare(`
    INSERT INTO giftcodes (code, silver, tickets, mat_id, mat_qty, max_uses, used_count, note, active)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1)
  `).run(code, silver, tickets, matId, matQty, maxUses, note);
  cloudSyncGiftcode(code);
  res.json({ ok: true, giftcode: db.prepare('SELECT * FROM giftcodes WHERE code = ?').get(code) });
});

app.post('/api/admin/giftcode/toggle', authRequired, adminRequired, (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const row = db.prepare('SELECT code, active FROM giftcodes WHERE code = ?').get(code);
  if (!row) return res.status(404).json({ error: 'Không tìm thấy Giftcode!' });
  const nextActive = row.active ? 0 : 1;
  db.prepare('UPDATE giftcodes SET active = ? WHERE code = ?').run(nextActive, row.code);
  cloudSyncGiftcode(row.code);
  res.json({ ok: true, code: row.code, active: nextActive });
});

app.post('/api/admin/buff-level', authRequired, adminRequired, (req, res) => {
  const userId = parseInt(req.body.userId, 10);
  const levels = Math.max(1, Math.min(500, parseInt(req.body.levels, 10) || 10));
  const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId);
  if (!u) return res.status(404).json({ error: 'Không tìm thấy tài khoản!' });
  const row = db.prepare('SELECT save_json FROM saves WHERE user_id = ?').get(userId);
  if (!row || !row.save_json) {
    return res.status(400).json({ error: `Tài khoản ${u.username} chưa có Cloud Save! Hãy lưu lên Cloud trước.` });
  }
  let saveObj;
  try { saveObj = JSON.parse(row.save_json); } catch (_) {
    return res.status(500).json({ error: 'Dữ liệu save bị lỗi!' });
  }
  if (!saveObj?.player?.skills || typeof saveObj.player.skills !== 'object') {
    return res.status(400).json({ error: 'Save chưa có dữ liệu kỹ năng!' });
  }
  const skKeys = Object.keys(saveObj.player.skills);
  if (skKeys.length === 0) return res.status(400).json({ error: 'Không tìm thấy kỹ năng trong save!' });

  for (let i = 0; i < levels; i++) {
    const k = skKeys[i % skKeys.length];
    const sk = saveObj.player.skills[k];
    if (!sk) continue;
    sk.lv = (Number(sk.lv) || 1) + 1;
    if (sk.lv > (Number(sk.cap) || 20)) sk.cap = sk.lv;
  }
  const newTotalLv = skKeys.reduce((sum, k) => sum + (Number(saveObj.player.skills[k]?.lv) || 1), 0);
  const newJson = JSON.stringify(saveObj);
  db.prepare(`UPDATE saves SET total_lv = ?, save_json = ?, updated_at = datetime('now') WHERE user_id = ?`).run(newTotalLv, newJson, userId);
  logAdminAudit(req, 'buff_level', userId, `+${levels} Lv -> totalLv=${newTotalLv}`);
  cloudSyncSaveByUserId(userId);
  if (userId !== req.user.id) {
    queuePendingAdminPatch(userId, { addLevels: levels });
    io.emit('admin:player_patch', {
      userId,
      addLevels: levels,
      newTotalLv,
      message: `👑 Admin đã buff +${levels} Level cho bạn (Tổng Lv mới: ${newTotalLv})!`
    });
  }
  res.json({
    ok: true,
    targetUsername: u.username,
    isSelf: userId === req.user.id,
    levelsAdded: levels,
    newTotalLv,
    ...(userId === req.user.id ? { skills: saveObj.player.skills } : {})
  });
});

app.post('/api/admin/set-chapter', authRequired, adminRequired, (req, res) => {
  const userId = parseInt(req.body.userId, 10);
  const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId);
  if (!u) return res.status(404).json({ error: 'Không tìm thấy tài khoản!' });
  const row = db.prepare('SELECT story_ch, save_json FROM saves WHERE user_id = ?').get(userId);
  if (!row || !row.save_json) {
    return res.status(400).json({ error: `Tài khoản ${u.username} chưa có Cloud Save! Hãy lưu lên Cloud trước.` });
  }
  let saveObj;
  try { saveObj = JSON.parse(row.save_json); } catch (_) {
    return res.status(500).json({ error: 'Dữ liệu save bị lỗi!' });
  }
  const oldChapter = Math.max(1, Number(saveObj.storyCh || row.story_ch || 1));
  let newChapter;
  if (req.body.chapter !== undefined && req.body.chapter !== null && req.body.chapter !== '') {
    newChapter = Math.max(1, Math.min(25, parseInt(req.body.chapter, 10) || oldChapter));
  } else {
    const delta = parseInt(req.body.delta, 10) || 1;
    newChapter = Math.max(1, Math.min(25, oldChapter + delta));
  }
  saveObj.storyCh = newChapter;
  if (!saveObj.world || typeof saveObj.world !== 'object') saveObj.world = {};
  if (newChapter >= 4) saveObj.world.blackMarketUnlocked = true;
  if (newChapter < 10) saveObj.storyDone = false;
  const newJson = JSON.stringify(saveObj);
  db.prepare(`UPDATE saves SET story_ch = ?, save_json = ?, updated_at = datetime('now') WHERE user_id = ?`).run(newChapter, newJson, userId);
  logAdminAudit(req, 'set_chapter', userId, `Ch.${oldChapter} -> Ch.${newChapter}`);
  cloudSyncSaveByUserId(userId);
  if (userId !== req.user.id) {
    queuePendingAdminPatch(userId, { setChapter: newChapter });
    io.emit('admin:player_patch', {
      userId,
      setChapter: newChapter,
      message: `👑 Admin đã chuyển bạn sang Chương ${newChapter}!`
    });
  }
  res.json({
    ok: true,
    targetUsername: u.username,
    isSelf: userId === req.user.id,
    oldChapter,
    newChapter
  });
});

app.post('/api/auth/ack-admin-patch', authRequired, (req, res) => {
  db.prepare(`UPDATE users SET pending_admin_patch = '' WHERE id = ?`).run(req.user.id);
  res.json({ ok: true });
});

app.get('/api/chat', (req, res) => {
  const afterId = parseInt(req.query?.afterId, 10) || 0;
  const rows = queryWorldChat(60, afterId);
  res.json({ ok: true, chat: rows });
});

app.post('/api/chat', authRequired, (req, res) => {
  if (!checkRateBucket(`chat:${req.user.id}`, 10, 15000, res, 'Bạn gửi tin nhắn quá nhanh! Vui lòng chờ vài giây.')) return;
  const msg = String(req.body?.message || '').trim().slice(0, 220);
  if (!msg) return res.status(400).json({ error: 'Nội dung tin nhắn không được trống!' });
  // Định danh người gửi TUYỆT ĐỐI theo user_id & username từ phiên xác thực (không tin payload client!)
  const authUserId = Number(req.user.id);
  const authAccountName = String(req.user.username || `Account#${authUserId}`);
  const save = db.prepare('SELECT char_name, race, loc FROM saves WHERE user_id = ?').get(authUserId);
  const charSnap = String(req.body?.charName || save?.char_name || '').trim().slice(0, 32);
  const race = String(req.body?.race || save?.race || 'human');
  const loc = String(req.body?.loc || save?.loc || 'frontier');
  const createdAt = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO world_chat (user_id, account_name, sender_name, race, loc, message, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(authUserId, authAccountName, charSnap, race, loc, msg, createdAt);
  const chatObj = {
    id: Number(info.lastInsertRowid),
    user_id: authUserId,
    account_name: authAccountName,
    sender_name: charSnap,
    race,
    loc,
    message: msg,
    created_at: createdAt
  };
  io.emit('chat:new', chatObj);
  res.json({ ok: true, chat: chatObj });
});

// ==================== 6F. HỆ THỐNG BẠN BÈ ONLINE (KẾT BẠN BẰNG MÃ HN-XXXX-XXXX / TÊN, CHẤP NHẬN, NHẮN TIN) ====================
function getFriendsPayloadForUser(userId, preferredCode = '') {
  const myCode = ensureUserFriendCode(userId, preferredCode);
  const incoming = db.prepare(`
    SELECT fr.id AS req_id, fr.from_user_id AS user_id, fr.created_at,
           u.username, u.friend_code, s.char_name, s.race, s.loc, s.total_lv
    FROM friend_requests fr
    JOIN users u ON u.id = fr.from_user_id
    LEFT JOIN saves s ON s.user_id = fr.from_user_id
    WHERE fr.to_user_id = ? AND fr.status = 'pending'
    ORDER BY fr.id DESC
  `).all(userId).map(r => ({
    reqId: r.req_id,
    userId: r.user_id,
    code: ensureUserFriendCode(r.user_id),
    name: r.char_name || r.username,
    username: r.username,
    race: r.race || 'human',
    loc: r.loc || 'frontier',
    totalLv: r.total_lv || 15,
    dir: 'in',
    createdAt: r.created_at
  }));

  const outgoing = db.prepare(`
    SELECT fr.id AS req_id, fr.to_user_id AS user_id, fr.created_at,
           u.username, u.friend_code, s.char_name, s.race, s.loc, s.total_lv
    FROM friend_requests fr
    JOIN users u ON u.id = fr.to_user_id
    LEFT JOIN saves s ON s.user_id = fr.to_user_id
    WHERE fr.from_user_id = ? AND fr.status = 'pending'
    ORDER BY fr.id DESC
  `).all(userId).map(r => ({
    reqId: r.req_id,
    userId: r.user_id,
    code: ensureUserFriendCode(r.user_id),
    name: r.char_name || r.username,
    username: r.username,
    race: r.race || 'human',
    loc: r.loc || 'frontier',
    totalLv: r.total_lv || 15,
    dir: 'out',
    createdAt: r.created_at
  }));

  const friends = db.prepare(`
    SELECT uf.friend_user_id AS user_id, uf.created_at,
           u.username, u.friend_code, s.char_name, s.race, s.loc, s.total_lv
    FROM user_friends uf
    JOIN users u ON u.id = uf.friend_user_id
    LEFT JOIN saves s ON s.user_id = uf.friend_user_id
    WHERE uf.user_id = ?
    ORDER BY uf.created_at DESC
  `).all(userId).map(r => ({
    userId: r.user_id,
    code: ensureUserFriendCode(r.user_id),
    name: r.char_name || r.username,
    username: r.username,
    race: r.race || 'human',
    loc: r.loc || 'frontier',
    totalLv: r.total_lv || 15,
    createdAt: r.created_at
  }));

  return { ok: true, myCode, incoming, outgoing, friends };
}

app.post('/api/friends/state', authRequired, (req, res) => {
  const pref = String(req.body?.preferredCode || '').trim();
  res.json(getFriendsPayloadForUser(req.user.id, pref));
});

app.get('/api/friends/state', authRequired, (req, res) => {
  res.json(getFriendsPayloadForUser(req.user.id));
});

app.post('/api/friends/request', authRequired, (req, res) => {
  const raw = String(req.body?.target || req.body?.code || '').trim();
  if (!raw) return res.status(400).json({ error: 'Vui lòng nhập Mã Bạn Bè (HN-XXXX-XXXX) hoặc Tên tài khoản!' });
  ensureUserFriendCode(req.user.id, req.body?.myCode || '');
  const upper = raw.toUpperCase();
  let target = null;
  if (/^HN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(upper)) {
    target = db.prepare('SELECT id, username, friend_code FROM users WHERE UPPER(friend_code) = ?').get(upper);
  }
  if (!target) {
    target = db.prepare('SELECT id, username, friend_code FROM users WHERE LOWER(username) = LOWER(?)').get(raw);
  }
  if (!target) {
    const sv = db.prepare('SELECT user_id FROM saves WHERE LOWER(char_name) = LOWER(?)').get(raw);
    if (sv) target = db.prepare('SELECT id, username, friend_code FROM users WHERE id = ?').get(sv.user_id);
  }
  if (!target) {
    return res.status(404).json({ error: `Không tìm thấy người chơi [${raw}]! Hãy bảo bạn bè đăng nhập Online & mở mục Bạn Hữu ít nhất 1 lần để đồng bộ mã.` });
  }
  if (target.id === req.user.id) {
    return res.status(400).json({ error: 'Không thể tự gửi lời mời kết bạn cho chính mình!' });
  }
  const already = db.prepare('SELECT 1 FROM user_friends WHERE user_id = ? AND friend_user_id = ?').get(req.user.id, target.id);
  if (already) return res.status(409).json({ error: 'Hai bạn đã là bạn hữu rồi!' });

  const mySave = db.prepare('SELECT char_name FROM saves WHERE user_id = ?').get(req.user.id);
  const myName = mySave?.char_name || req.user.username;

  // Nếu đối phương đã gửi lời mời trước -> tự động kết bạn luôn!
  const reverse = db.prepare(`SELECT id FROM friend_requests WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending'`).get(target.id, req.user.id);
  if (reverse) {
    db.prepare(`DELETE FROM friend_requests WHERE id = ?`).run(reverse.id);
    db.prepare(`INSERT OR IGNORE INTO user_friends (user_id, friend_user_id) VALUES (?, ?)`).run(req.user.id, target.id);
    db.prepare(`INSERT OR IGNORE INTO user_friends (user_id, friend_user_id) VALUES (?, ?)`).run(target.id, req.user.id);
    io.emit('friends:update', {
      userIds: [req.user.id, target.id],
      notifyUserId: target.id,
      text: `🤝 [${myName}] đã chấp nhận kết bạn với bạn!`
    });
    return res.json({ ok: true, autoAccepted: true, targetName: target.username, state: getFriendsPayloadForUser(req.user.id) });
  }

  const dup = db.prepare(`SELECT id FROM friend_requests WHERE from_user_id = ? AND to_user_id = ? AND status = 'pending'`).get(req.user.id, target.id);
  if (dup) return res.status(409).json({ error: 'Bạn đã gửi lời mời tới người này rồi, đang chờ phản hồi!' });

  db.prepare(`INSERT OR REPLACE INTO friend_requests (from_user_id, to_user_id, status, created_at) VALUES (?, ?, 'pending', datetime('now'))`).run(req.user.id, target.id);
  io.emit('friends:update', {
    userIds: [req.user.id, target.id],
    notifyUserId: target.id,
    text: `📨 [${myName}] vừa gửi lời mời kết bạn cho bạn! Mở mục Bạn Hữu → Lời Mời để chấp nhận.`
  });
  res.json({ ok: true, targetName: target.username, state: getFriendsPayloadForUser(req.user.id) });
});

app.post('/api/friends/respond', authRequired, (req, res) => {
  const reqId = parseInt(req.body?.reqId, 10);
  const action = String(req.body?.action || '').trim();
  const row = db.prepare(`SELECT * FROM friend_requests WHERE id = ? AND to_user_id = ? AND status = 'pending'`).get(reqId, req.user.id);
  if (!row) return res.status(404).json({ error: 'Lời mời không tồn tại hoặc đã được xử lý!' });

  const mySave = db.prepare('SELECT char_name FROM saves WHERE user_id = ?').get(req.user.id);
  const myName = mySave?.char_name || req.user.username;

  if (action === 'accept') {
    db.prepare(`DELETE FROM friend_requests WHERE id = ?`).run(row.id);
    db.prepare(`INSERT OR IGNORE INTO user_friends (user_id, friend_user_id) VALUES (?, ?)`).run(req.user.id, row.from_user_id);
    db.prepare(`INSERT OR IGNORE INTO user_friends (user_id, friend_user_id) VALUES (?, ?)`).run(row.from_user_id, req.user.id);
    io.emit('friends:update', {
      userIds: [req.user.id, row.from_user_id],
      notifyUserId: row.from_user_id,
      text: `🤝 [${myName}] đã đồng ý lời mời kết bạn của bạn!`
    });
  } else {
    db.prepare(`DELETE FROM friend_requests WHERE id = ?`).run(row.id);
    io.emit('friends:update', { userIds: [req.user.id, row.from_user_id] });
  }
  res.json({ ok: true, state: getFriendsPayloadForUser(req.user.id) });
});

app.post('/api/friends/remove', authRequired, (req, res) => {
  const friendUserId = parseInt(req.body?.friendUserId, 10);
  if (!friendUserId) return res.status(400).json({ error: 'Thiếu ID bạn bè!' });
  db.prepare(`DELETE FROM user_friends WHERE (user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?)`).run(req.user.id, friendUserId, friendUserId, req.user.id);
  io.emit('friends:update', { userIds: [req.user.id, friendUserId] });
  res.json({ ok: true, state: getFriendsPayloadForUser(req.user.id) });
});

app.get('/api/friends/chat/:friendUserId', authRequired, (req, res) => {
  const fid = parseInt(req.params.friendUserId, 10);
  const msgs = db.prepare(`
    SELECT id, from_user_id, to_user_id, message, created_at
    FROM friend_messages
    WHERE (from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?)
    ORDER BY id DESC LIMIT 50
  `).all(req.user.id, fid, fid, req.user.id).reverse();
  res.json({ ok: true, messages: msgs });
});

app.post('/api/friends/chat', authRequired, (req, res) => {
  const fid = parseInt(req.body?.friendUserId, 10);
  const msg = String(req.body?.message || '').trim().slice(0, 200);
  if (!fid || !msg) return res.status(400).json({ error: 'Tin nhắn không hợp lệ!' });
  const isFr = db.prepare('SELECT 1 FROM user_friends WHERE user_id = ? AND friend_user_id = ?').get(req.user.id, fid);
  if (!isFr) return res.status(403).json({ error: 'Hai bạn chưa kết bạn với nhau!' });
  const info = db.prepare(`INSERT INTO friend_messages (from_user_id, to_user_id, message) VALUES (?, ?, ?)`).run(req.user.id, fid, msg);
  const mySave = db.prepare('SELECT char_name FROM saves WHERE user_id = ?').get(req.user.id);
  const chatObj = {
    id: Number(info.lastInsertRowid),
    from_user_id: req.user.id,
    to_user_id: fid,
    senderName: mySave?.char_name || req.user.username,
    message: msg,
    created_at: new Date().toISOString()
  };
  io.emit('friends:chat', chatObj);
  res.json({ ok: true, chat: chatObj });
});

app.post('/api/giftcode/redeem', authRequired, (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: 'Vui lòng nhập mã Giftcode!' });
  db.exec('BEGIN IMMEDIATE');
  try {
    const gc = db.prepare('SELECT * FROM giftcodes WHERE code = ?').get(code);
    if (!gc) { db.exec('ROLLBACK'); return res.status(404).json({ error: 'Mã Giftcode không tồn tại!' }); }
    if (!gc.active) { db.exec('ROLLBACK'); return res.status(400).json({ error: 'Mã Giftcode này đã bị tạm khóa!' }); }
    if (gc.used_count >= gc.max_uses) { db.exec('ROLLBACK'); return res.status(400).json({ error: 'Mã Giftcode đã hết lượt sử dụng!' }); }
    const claimed = db.prepare('SELECT 1 FROM giftcode_claims WHERE code = ? AND user_id = ?').get(gc.code, req.user.id);
    if (claimed) { db.exec('ROLLBACK'); return res.status(409).json({ error: 'Tài khoản của bạn đã sử dụng mã Giftcode này rồi!' }); }

    db.prepare('UPDATE giftcodes SET used_count = used_count + 1 WHERE code = ?').run(gc.code);
    db.prepare('INSERT INTO giftcode_claims (code, user_id) VALUES (?, ?)').run(gc.code, req.user.id);
    db.exec('COMMIT');

    cloudSyncGiftcode(gc.code);
    cloudSyncGiftcodeClaim(gc.code, req.user.id);
    res.json({
      ok: true,
      reward: {
        code: gc.code,
        silver: gc.silver,
        tickets: gc.tickets,
        matId: gc.mat_id,
        matQty: gc.mat_qty,
        note: gc.note
      }
    });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: 'Lỗi khi đổi Giftcode!' });
  }
});

app.post('/api/admin/grant', authRequired, adminRequired, (req, res) => {
  const targetUserId = parseInt(req.body.userId, 10);
  const silver = Math.max(0, Math.min(50000, parseInt(req.body.silver, 10) || 0));
  const tickets = Math.max(0, Math.min(200, parseInt(req.body.tickets, 10) || 0));
  const matId = String(req.body.matId || '').trim();
  const matQty = Math.max(0, Math.min(50, parseInt(req.body.matQty, 10) || 0));
  const title = String(req.body.title || '👑 Quà Từ Quản Trị Viên').slice(0, 60);
  const body = String(req.body.body || 'Quản trị viên đã gửi phần thưởng hỗ trợ vào Hòm Thư của bạn!').slice(0, 220);

  const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetUserId);
  if (!u) return res.status(404).json({ error: 'Không tìm thấy tài khoản!' });

  const reward = {};
  if (silver > 0) reward.silver = silver;
  if (tickets > 0) reward.tickets = tickets;
  if (matId && matQty > 0) { reward.matId = matId; reward.matQty = matQty; }
  if (Object.keys(reward).length === 0) return res.status(400).json({ error: 'Hãy nhập ít nhất 1 phần quà (Bạc / Vé Gacha / Nguyên liệu)!' });

  db.prepare('INSERT INTO mailbox (user_id, title, body, reward_json) VALUES (?, ?, ?, ?)').run(
    u.id, title, body, JSON.stringify(reward)
  );
  res.json({ ok: true, targetUsername: u.username, reward });
});

app.post('/api/admin/broadcast', authRequired, adminRequired, (req, res) => {
  const msg = String(req.body.message || '').trim().slice(0, 220);
  if (!msg) return res.status(400).json({ error: 'Nội dung thông báo không được trống!' });
  io.emit('world:notice', { text: `📢 [THÔNG BÁO ADMIN] ${msg}` });
  const info = db.prepare(`INSERT INTO world_chat (user_id, sender_name, race, loc, message) VALUES (?, ?, ?, ?, ?)`).run(
    req.user.id, '👑 [ADMIN]', 'arcanist', 'frontier', msg
  );
  io.emit('chat:new', {
    id: Number(info.lastInsertRowid),
    sender_name: '👑 [ADMIN]',
    race: 'arcanist',
    loc: 'frontier',
    message: msg,
    created_at: new Date().toISOString()
  });
  res.json({ ok: true });
});

app.post('/api/admin/set-role', authRequired, adminRequired, (req, res) => {
  const targetUserId = parseInt(req.body.userId, 10);
  const rawRole = String(req.body.role || 'user').trim().toLowerCase();
  const newRole = (rawRole === 'admin' || rawRole === 'development') ? rawRole : 'user';
  if (targetUserId === req.user.id && newRole !== 'admin') {
    return res.status(400).json({ error: 'Không thể tự gỡ quyền Admin của chính mình!' });
  }
  const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetUserId);
  if (!u) return res.status(404).json({ error: 'Không tìm thấy tài khoản!' });
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(newRole, targetUserId);
  logAdminAudit(req, 'set_role', targetUserId, `role=${newRole}`);
  cloudSyncUserById(targetUserId);
  res.json({ ok: true, username: u.username, role: newRole });
});

app.post('/api/admin/reset-password', authRequired, adminRequired, (req, res) => {
  const targetUserId = parseInt(req.body.userId, 10);
  const newPassword = String(req.body.newPassword || '');
  if (newPassword.length < 6) return res.status(400).json({ error: 'Mật khẩu mới cần tối thiểu 6 ký tự!' });
  const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetUserId);
  if (!u) return res.status(404).json({ error: 'Không tìm thấy tài khoản!' });
  db.prepare('UPDATE users SET pass_hash = ?, token = NULL WHERE id = ?').run(hashPassword(newPassword), targetUserId);
  cloudSyncUserById(targetUserId);
  res.json({ ok: true, username: u.username });
});

app.post('/api/admin/delete-save', authRequired, adminRequired, (req, res) => {
  const targetUserId = parseInt(req.body.userId, 10);
  const info = db.prepare('DELETE FROM saves WHERE user_id = ?').run(targetUserId);
  cloudDeleteSaveByUserId(targetUserId);
  res.json({ ok: true, deleted: info.changes > 0 });
});

app.get('/api/admin/export-backup', authRequired, adminRequired, (req, res) => {
  const users = db.prepare('SELECT id, username, role, pending_silver, created_at FROM users ORDER BY id ASC').all();
  const saves = db.prepare('SELECT user_id, char_name, race, day, total_lv, story_ch, silver, loc, updated_at, save_json FROM saves ORDER BY user_id ASC').all();
  const guilds = db.prepare('SELECT * FROM guilds ORDER BY id ASC').all();
  res.json({
    exportedAt: new Date().toISOString(),
    dbPath: path.join(DATA_DIR, 'hoang_nguyen.db'),
    users,
    saves: saves.map(s => ({ ...s, save: JSON.parse(s.save_json || '{}'), save_json: undefined })),
    guilds
  });
});

// ==================== 6. API CLOUD SAVE & BẢNG XẾP HẠNG ====================
app.delete('/api/save', authRequired, (req, res) => {
  db.prepare('DELETE FROM saves WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true, cleared: true });
});

app.get('/api/save', authRequired, (req, res) => {
  const row = db.prepare('SELECT save_json, save_version, updated_at FROM saves WHERE user_id = ?').get(req.user.id);
  if (!row) return res.status(404).json({ error: 'Chưa có dữ liệu lưu trên Cloud!' });
  res.json({
    save: JSON.parse(row.save_json),
    saveVersion: Number(row.save_version || 1),
    updatedAt: row.updated_at,
    pendingSilver: req.user.pending_silver || 0
  });
});

app.get('/api/save/backups', authRequired, (req, res) => {
  const rows = db.prepare(`
    SELECT id, save_version, char_name, total_lv, created_at
    FROM save_backups WHERE user_id = ? ORDER BY id DESC LIMIT 5
  `).all(req.user.id);
  res.json({ ok: true, backups: rows });
});

app.post('/api/save/restore', authRequired, (req, res) => {
  const backupId = parseInt(req.body?.backupId, 10);
  const bk = db.prepare('SELECT * FROM save_backups WHERE id = ? AND user_id = ?').get(backupId, req.user.id);
  if (!bk) return res.status(404).json({ error: 'Không tìm thấy bản sao lưu hợp lệ!' });
  let saveObj;
  try { saveObj = JSON.parse(bk.save_json); } catch (_) { return res.status(500).json({ error: 'Bản sao lưu bị hỏng!' }); }
  const curRow = db.prepare('SELECT save_version FROM saves WHERE user_id = ?').get(req.user.id);
  const nextVer = Number(curRow?.save_version || 0) + 1;
  const p = saveObj.player || {};
  db.prepare(`
    INSERT INTO saves (user_id, char_name, race, gender, day, kills, total_lv, story_ch, silver, loc, save_json, save_version, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      char_name = excluded.char_name, race = excluded.race, gender = excluded.gender,
      day = excluded.day, kills = excluded.kills, total_lv = excluded.total_lv,
      story_ch = excluded.story_ch, silver = excluded.silver, loc = excluded.loc,
      save_json = excluded.save_json, save_version = excluded.save_version, updated_at = datetime('now')
  `).run(
    req.user.id,
    String(p.name || req.user.username).slice(0, 32),
    String(p.race || 'human'), String(p.gender || 'male'),
    Number(saveObj.world?.day || 1), Number(saveObj.kills || 0),
    Number(bk.total_lv || 15), Number(saveObj.storyCh || 1),
    Number(p.silver || 0), String(p.loc || 'frontier'),
    bk.save_json, nextVer
  );
  cloudSyncSaveByUserId(req.user.id);
  res.json({ ok: true, save: saveObj, saveVersion: nextVer, restoredFromBackupId: bk.id });
});

app.post('/api/save', authRequired, (req, res) => {
  const G = req.body.save;
  if (!G || !G.player || !G.world) {
    return res.status(400).json({ error: 'Dữ liệu Save không hợp lệ!' });
  }
  const saveCheckStr = JSON.stringify(G);
  if (saveCheckStr.length > 2 * 1024 * 1024) {
    return res.status(413).json({ error: 'Dung lượng bản lưu vượt quá giới hạn 2MB!' });
  }

  // Optimistic Locking: phát hiện xung đột khi 2 thiết bị cùng sửa một nhân vật
  const existing = db.prepare('SELECT save_version, char_name, total_lv, save_json, updated_at FROM saves WHERE user_id = ?').get(req.user.id);
  const serverVer = existing ? Number(existing.save_version || 1) : 0;
  const hasExpected = req.body.expectedVersion !== undefined && req.body.expectedVersion !== null && req.body.expectedVersion !== '';
  const expectedVer = hasExpected ? Number(req.body.expectedVersion) : null;
  if (existing && expectedVer !== null && !req.body.force && serverVer > expectedVer) {
    return res.status(409).json({
      error: `Xung đột bản lưu! Cloud đang ở phiên bản v${serverVer} (máy bạn đang ở v${expectedVer}). Hãy tải lại bản mới nhất từ Cloud hoặc xác nhận ghi đè.`,
      code: 'VERSION_CONFLICT',
      serverVersion: serverVer,
      serverUpdatedAt: existing.updated_at
    });
  }

  // Lưu bản sao lưu trước khi ghi đè (giữ tối đa 5 bản gần nhất / user)
  if (existing && existing.save_json) {
    try {
      db.prepare(`INSERT INTO save_backups (user_id, save_version, char_name, total_lv, save_json) VALUES (?, ?, ?, ?, ?)`).run(
        req.user.id, serverVer, existing.char_name || '', Number(existing.total_lv || 15), existing.save_json
      );
      db.prepare(`DELETE FROM save_backups WHERE user_id = ? AND id NOT IN (SELECT id FROM save_backups WHERE user_id = ? ORDER BY id DESC LIMIT 5)`).run(req.user.id, req.user.id);
    } catch (_) {}
  }

  const adminPatchApplied = consumePendingAdminPatch(req.user.id, G);
  const p = G.player;
  const totalLv = Object.values(p.skills || {}).reduce((acc, sk) => acc + (Number(sk.lv) || 1), 0);
  const saveStr = JSON.stringify(G);
  const nextVer = serverVer + 1;

  db.prepare(`
    INSERT INTO saves (user_id, char_name, race, gender, day, kills, total_lv, story_ch, silver, loc, save_json, save_version, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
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
      save_version = excluded.save_version,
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
    saveStr,
    nextVer
  );
  cloudSyncSaveByUserId(req.user.id);

  res.json({ ok: true, saveVersion: nextVer, totalLv, updatedAt: new Date().toISOString(), ...(adminPatchApplied ? { adminPatchApplied } : {}) });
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
    myGuild = db.prepare('SELECT id, name, level, exp, boss_hp, boss_max_hp, slogan, crest_json, created_at FROM guilds WHERE id = ?').get(mem.guild_id);
    members = db.prepare(`
      SELECT COALESCE(s.char_name, u.username, 'Thành viên') AS char_name, COALESCE(s.total_lv, 15) AS total_lv, gm.role, gm.contrib
      FROM guild_members gm
      LEFT JOIN users u ON u.id = gm.user_id
      LEFT JOIN saves s ON s.user_id = gm.user_id
      WHERE gm.guild_id = ?
      ORDER BY gm.contrib DESC LIMIT 30
    `).all(mem.guild_id);
  }
  const guilds = db.prepare(`
    SELECT g.id, g.name, g.level, g.exp, g.boss_hp, g.boss_max_hp, g.slogan, g.crest_json, COUNT(gm.user_id) AS member_count
    FROM guilds g
    LEFT JOIN guild_members gm ON gm.guild_id = g.id
    GROUP BY g.id
    ORDER BY g.level DESC, g.exp DESC, member_count DESC LIMIT 30
  `).all();
  res.json({ myGuild, myRole: mem?.role || null, members, guilds });
});

app.post('/api/guild/create', authRequired, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 24);
  const slogan = String(req.body.slogan || 'Đoàn kết chinh phục Vết Nứt!').trim().slice(0, 80);
  const crestJson = JSON.stringify(req.body.crest && typeof req.body.crest === 'object' ? req.body.crest : {});
  if (name.length < 3) return res.status(400).json({ error: 'Tên Bang Hội cần 3–24 ký tự!' });
  const inG = db.prepare('SELECT guild_id FROM guild_members WHERE user_id = ?').get(req.user.id);
  if (inG) return res.status(409).json({ error: 'Bạn đã thuộc một Bang Hội khác!' });
  const dup = db.prepare('SELECT id FROM guilds WHERE name = ?').get(name);
  if (dup) return res.status(409).json({ error: 'Tên Bang Hội đã tồn tại!' });
  const info = db.prepare('INSERT INTO guilds (name, leader_id, slogan, crest_json) VALUES (?, ?, ?, ?)').run(name, req.user.id, slogan, crestJson);
  const gid = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO guild_members (user_id, guild_id, role) VALUES (?, ?, ?)').run(req.user.id, gid, 'leader');
  cloudSyncGuildById(gid);
  cloudSyncGuildMember(req.user.id);
  io.emit('world:notice', { text: `🏰 [BANG HỘI] Bang Hội [${name}] vừa được thành lập trên Hoang Nguyên!` });
  res.json({ ok: true, guildId: gid });
});

app.post('/api/guild/join', authRequired, (req, res) => {
  const guildId = parseInt(req.body.guildId, 10);
  const inG = db.prepare('SELECT guild_id FROM guild_members WHERE user_id = ?').get(req.user.id);
  if (inG) return res.status(409).json({ error: 'Bạn đã ở trong Bang Hội rồi!' });
  const g = db.prepare('SELECT id, name FROM guilds WHERE id = ?').get(guildId);
  if (!g) return res.status(404).json({ error: 'Không tìm thấy Bang Hội!' });
  db.prepare('INSERT INTO guild_members (user_id, guild_id, role) VALUES (?, ?, ?)').run(req.user.id, g.id, 'member');
  cloudSyncGuildMember(req.user.id);
  res.json({ ok: true, name: g.name });
});

app.post('/api/guild/leave', authRequired, (req, res) => {
  db.prepare('DELETE FROM guild_members WHERE user_id = ?').run(req.user.id);
  cloudSyncGuildMember(req.user.id);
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
  cloudSyncGuildById(g.id);
  cloudSyncGuildMember(req.user.id);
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
  cloudSyncGuildById(g.id);
  cloudSyncGuildMember(req.user.id);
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
  const chat = queryWorldChat(60, 0);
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
    const authUserId = Number(user.id);
    const authAccountName = String(user.username || `Account#${authUserId}`);
    const charSnap = String(payload?.charName || '').trim().slice(0, 32);
    const race = String(payload?.race || 'human');
    const loc = String(payload?.loc || 'frontier');
    const createdAt = new Date().toISOString();

    const info = db.prepare(`
      INSERT INTO world_chat (user_id, account_name, sender_name, race, loc, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(authUserId, authAccountName, charSnap, race, loc, msg, createdAt);

    io.emit('chat:new', {
      id: Number(info.lastInsertRowid),
      user_id: authUserId,
      account_name: authAccountName,
      sender_name: charSnap,
      race,
      loc,
      message: msg,
      created_at: createdAt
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

// ==================== 7E. API SÒNG BẠC ONLINE ĐẤU VỚI BẠN BÈ (XÌ DÁCH 1v1 / CO-OP BOT · TIẾN LÊN 2-4 TỤ · TAY ĐÔI) ====================
function serverBuildDeck() {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const deck = [];
  for (const s of suits) for (const r of ranks) deck.push({ r, s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function serverEvalXiDach(cards) {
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
}

function serverCompareXiDach(a, b) {
  if (a.rank === 0 && b.rank === 0) return 0; // Cùng quắc hòa
  if (a.rank > b.rank) return 1;
  if (a.rank < b.rank) return -1;
  if (a.rank === 3 && b.rank === 3) return a.pts < b.pts ? 1 : (a.pts > b.pts ? -1 : 0); // Ngũ linh ít điểm hơn thắng
  return a.pts > b.pts ? 1 : (a.pts < b.pts ? -1 : 0);
}

function serverDealXiDachHand(includeBotDealer = false) {
  const deck = serverBuildDeck();
  const drawFor = (minStop = 16) => {
    const cards = [deck.pop(), deck.pop()];
    let ev = serverEvalXiDach(cards);
    while (ev.rank === 2 && ev.pts < minStop && cards.length < 5) { cards.push(deck.pop()); ev = serverEvalXiDach(cards); }
    return { cards, ev };
  };
  const host = drawFor(16);
  const guest = drawFor(16);
  const botDealer = includeBotDealer ? drawFor(16) : null;
  return { host, guest, botDealer };
}

function serverRunTienLenMatch(seatDefs) {
  const deck = serverBuildDeck();
  const TL_R = ['3','4','5','6','7','8','9','10','J','Q','K','A','2'];
  const TL_S = ['♠','♣','♦','♥'];
  const wOf = (c) => TL_R.indexOf(c.r) * 4 + TL_S.indexOf(c.s);
  const sortH = (h) => h.slice().sort((a, b) => wOf(a) - wOf(b));
  const seats = seatDefs.map((s, idx) => ({ ...s, hand: sortH(deck.slice(idx * 13, (idx + 1) * 13)), passed: false }));

  // Mô phỏng nhanh ván Tiến Lên đầy đủ theo luật chặt bài trên bàn (tối đa 200 lượt)
  let turn = 0;
  let tableW = -1;
  let tableOwner = -1;
  let rounds = 0;
  while (rounds < 200) {
    rounds++;
    const cur = seats[turn];
    if (cur.passed) {
      turn = (turn + 1) % seats.length;
      continue;
    }
    if (turn === tableOwner) {
      tableW = -1;
      seats.forEach(s => s.passed = false);
    }
    const idx = tableW < 0 ? 0 : cur.hand.findIndex(c => wOf(c) > tableW);
    if (idx >= 0) {
      const card = cur.hand.splice(idx, 1)[0];
      tableW = wOf(card);
      tableOwner = turn;
      if (cur.hand.length === 0) {
        return { winnerSeat: cur, standings: seats.map(s => ({ name: s.name, role: s.role, left: s.hand.length })) };
      }
    } else {
      cur.passed = true;
    }
    turn = (turn + 1) % seats.length;
  }
  seats.sort((a, b) => a.hand.length - b.hand.length);
  return { winnerSeat: seats[0], standings: seats.map(s => ({ name: s.name, role: s.role, left: s.hand.length })) };
}

const VALID_CASINO_TYPES = new Set(['xidach', 'xidach_pvp', 'xidach_bot', 'tienlen_pvp', 'tienlen_2p2b', 'tienlen_3p1b', 'duel']);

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
  const rawType = String(req.body.gameType || 'xidach_pvp');
  const gameType = VALID_CASINO_TYPES.has(rawType) ? rawType : 'xidach_pvp';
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
    let winPayout = rm.bet_silver * 2 - rake;
    let hostPendingAdd = 0;
    let guestClientPayout = 0;

    if (rm.game_type === 'xidach_bot') {
      // Cả 2 đều là Người Chơi, Bot Bảo Phúc làm Nhà Cái!
      const dealt = serverDealXiDachHand(true);
      const h = dealt.host.ev, g = dealt.guest.ev, b = dealt.botDealer.ev;
      const hVsB = serverCompareXiDach(h, b);
      const gVsB = serverCompareXiDach(g, b);
      hostPendingAdd = hVsB > 0 ? (rm.bet_silver * 2 - rake) : (hVsB === 0 ? rm.bet_silver : 0);
      guestClientPayout = gVsB > 0 ? (rm.bet_silver * 2 - rake) : (gVsB === 0 ? rm.bet_silver : 0);
      winner = (hVsB > 0 && gVsB > 0) ? 'both' : hVsB > 0 ? 'host' : gVsB > 0 ? 'guest' : (hVsB === 0 || gVsB === 0) ? 'draw' : 'bot';
      detail = {
        mode: 'xidach_bot',
        hostCards: dealt.host.cards, hostLabel: h.label, hostRes: hVsB,
        guestCards: dealt.guest.cards, guestLabel: g.label, guestRes: gVsB,
        botCards: dealt.botDealer.cards, botLabel: b.label
      };
      summary = `[Cùng Bạn vs Bot Cái] ${rm.host_name} (${h.label}) & ${guestName} (${g.label}) vs Bot Cái (${b.label})`;
    } else if (rm.game_type === 'xidach' || rm.game_type === 'xidach_pvp') {
      // Solo 1v1 trực tiếp với bạn bè!
      const dealt = serverDealXiDachHand(false);
      const h = dealt.host.ev, g = dealt.guest.ev;
      const cmp = serverCompareXiDach(h, g);
      winner = cmp > 0 ? 'host' : cmp < 0 ? 'guest' : 'draw';
      if (winner === 'host') hostPendingAdd = winPayout;
      else if (winner === 'guest') guestClientPayout = winPayout;
      else { hostPendingAdd = rm.bet_silver; guestClientPayout = rm.bet_silver; }
      detail = { mode: 'xidach_pvp', hostCards: dealt.host.cards, hostLabel: h.label, guestCards: dealt.guest.cards, guestLabel: g.label };
      summary = `[Xì Dách 1v1] ${rm.host_name} (${h.label}) vs ${guestName} (${g.label})`;
    } else if (rm.game_type === 'tienlen_pvp' || rm.game_type === 'tienlen_2p2b' || rm.game_type === 'tienlen_3p1b') {
      const seatDefs = [
        { name: rm.host_name, role: 'host' },
        { name: guestName, role: 'guest' }
      ];
      if (rm.game_type === 'tienlen_2p2b') {
        seatDefs.push({ name: 'Bot Bảo Phúc', role: 'bot' }, { name: 'Bot Lão Hắc', role: 'bot' });
      } else if (rm.game_type === 'tienlen_3p1b') {
        seatDefs.push({ name: 'Bot Mỹ Nhân', role: 'bot' });
      }
      const tlRes = serverRunTienLenMatch(seatDefs);
      const seatN = seatDefs.length;
      winPayout = rm.bet_silver * seatN - rake;
      winner = tlRes.winnerSeat.role; // 'host' | 'guest' | 'bot'
      if (winner === 'host') hostPendingAdd = winPayout;
      else if (winner === 'guest') guestClientPayout = winPayout;
      detail = { mode: rm.game_type, seatCount: seatN, winnerName: tlRes.winnerSeat.name, standings: tlRes.standings };
      const modeLabel = rm.game_type === 'tienlen_pvp' ? 'Tiến Lên 1v1' : (rm.game_type === 'tienlen_2p2b' ? 'Tiến Lên 2P+2Bot' : 'Tiến Lên 3 Tụ');
      summary = `[${modeLabel}] ${tlRes.winnerSeat.name} về nhất! (${tlRes.standings.map(s => `${s.name}:${s.left} lá`).join(' · ')})`;
    } else {
      const hp = Math.floor(Math.random() * 83) + 18;
      const gp = Math.floor(Math.random() * 83) + 18;
      winner = hp > gp ? 'host' : gp > hp ? 'guest' : 'draw';
      if (winner === 'host') hostPendingAdd = winPayout;
      else if (winner === 'guest') guestClientPayout = winPayout;
      else { hostPendingAdd = rm.bet_silver; guestClientPayout = rm.bet_silver; }
      detail = { hostPower: hp, guestPower: gp };
      summary = `${rm.host_name} (Lực ${hp}) vs ${guestName} (Lực ${gp})`;
    }

    if (hostPendingAdd > 0) {
      db.prepare(`UPDATE users SET pending_silver = pending_silver + ? WHERE id = ?`).run(hostPendingAdd, rm.host_id);
    }

    const resultObj = { winner, rake, winPayout, summary, detail };
    db.prepare(`UPDATE casino_rooms SET status = 'done', guest_id = ?, guest_name = ?, result_json = ? WHERE id = ?`).run(
      req.user.id, guestName, JSON.stringify(resultObj), roomId
    );
    db.exec('COMMIT');

    io.emit('casino:update');
    io.emit('world:notice', { text: `[Sòng Bạc Online] ${summary}` });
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

async function startServer(port = PORT) {
  await restoreFromSupabaseOnBoot();
  ensureSeedAdminAccount();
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
  restoreFromSupabaseOnBoot().finally(() => {
    ensureSeedAdminAccount();
    server.listen(PORT, () => {
      console.log(`Hoang Nguyen Liet Gioi Online Server running at http://localhost:${PORT}`);
    });
  });
}

module.exports = { startServer, server };
