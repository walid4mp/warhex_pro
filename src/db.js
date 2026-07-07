/**
 * db.js — PostgreSQL data layer with automatic JSON fallback.
 *
 * If DATABASE_URL is set and the connection succeeds → PostgreSQL.
 * Otherwise → JSON files in ./data/ (zero-config dev mode).
 *
 * All methods return Promises and never crash the server.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const logger = require('./logger');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILES = {
  users: path.join(DATA_DIR, 'users.json'),
  matches: path.join(DATA_DIR, 'matches.json'),
  friends: path.join(DATA_DIR, 'friends.json'),
  achievements: path.join(DATA_DIR, 'achievements.json'),
};

// Ensure data dir + files exist
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
for (const [k, f] of Object.entries(FILES)) {
  if (!fs.existsSync(f)) fs.writeFileSync(f, '[]');
}

let pool = null;
let usePG = false;

function initPg() {
  const cs = process.env.DATABASE_URL;
  if (!cs || cs.includes('user:password@localhost')) {
    logger.info('No valid DATABASE_URL — using JSON file storage');
    return false;
  }
  try {
    pool = new Pool({
      connectionString: cs,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    pool.query('SELECT 1').then(() => {
      usePG = true;
      logger.info('PostgreSQL connected and verified');
    }).catch(err => {
      logger.warn('PG connection failed — falling back to JSON', { error: err.message });
      usePG = false;
      pool = null;
    });
    usePG = true; // optimistic; corrected by test
    return true;
  } catch (e) {
    logger.warn('PG init error', { error: e.message });
    return false;
  }
}

async function pgQ(text, params) {
  try { return await pool.query(text, params); }
  catch (err) {
    logger.warn('PG query failed, falling back', { error: err.message });
    usePG = false;
    throw err;
  }
}

// ───────────── JSON helpers ─────────────
function rj(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } }
function wj(file, d) { fs.writeFileSync(file, JSON.stringify(d, null, 2)); }

// ───────────── Users ─────────────
async function findUser(username) {
  if (usePG && pool) {
    try { const r = await pgQ('SELECT * FROM users WHERE LOWER(username)=LOWER($1)', [username]); return r.rows[0] || null; }
    catch { /* fall through */ }
  }
  return rj(FILES.users).find(u => u.username.toLowerCase() === username.toLowerCase()) || null;
}

async function createUser(username, passwordHash) {
  if (usePG && pool) {
    try {
      const r = await pgQ(
        `INSERT INTO users (username, password_hash)
         VALUES ($1,$2) RETURNING id,username,avatar,coins,gems,level,xp,wins,losses,draws,elo`,
        [username, passwordHash]);
      return r.rows[0];
    } catch { /* fall through */ }
  }
  const users = rj(FILES.users);
  const u = {
    id: users.length + 1, username, password: passwordHash, avatar: '♞',
    coins: 127150, gems: 10255, level: 1, xp: 0, wins: 0, losses: 0, draws: 0, elo: 1200,
    created_at: new Date().toISOString(),
  };
  users.push(u); wj(FILES.users, users);
  return u;
}

async function updateUserStats(username, { win, loss, draw, xpGain, eloDelta }) {
  if (usePG && pool) {
    try {
      await pgQ(
        `UPDATE users SET
          wins=wins+COALESCE($2,0), losses=losses+COALESCE($3,0), draws=draws+COALESCE($4,0),
          xp=xp+COALESCE($5,0), level=GREATEST(1,(xp+COALESCE($5,0))/500+1)::int,
          coins=coins+COALESCE($6,0), elo=elo+COALESCE($7,0), last_login=NOW()
        WHERE LOWER(username)=LOWER($1)`,
        [username, win?1:0, loss?1:0, draw?1:0, xpGain||0, win?50:(draw?15:0), eloDelta||0]);
      return;
    } catch { /* fall through */ }
  }
  const users = rj(FILES.users);
  const u = users.find(x => x.username.toLowerCase() === username.toLowerCase());
  if (u) {
    if (win) { u.wins++; u.coins += 50; }
    if (loss) u.losses++;
    if (draw) { u.draws++; u.coins += 15; }
    u.xp = (u.xp||0) + (xpGain||0);
    u.level = Math.max(1, Math.floor((u.xp||0)/500)+1);
    u.elo = (u.elo||1200) + (eloDelta||0);
    u.last_login = new Date().toISOString();
    wj(FILES.users, users);
  }
}

async function safeUser(user) {
  return {
    id: user.id, username: user.username, avatar: user.avatar || '♞',
    coins: user.coins||0, gems: user.gems||0, level: user.level||1,
    xp: user.xp||0, wins: user.wins||0, losses: user.losses||0, draws: user.draws||0,
    elo: user.elo||1200,
  };
}

// ───────────── Matches ─────────────
async function saveMatch(match) {
  if (usePG && pool) {
    try {
      const r = await pgQ(
        `INSERT INTO matches (game_type,room_code,players,winner,state_snapshot,duration_sec)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [match.game_type, match.room_code, JSON.stringify(match.players),
         match.winner, JSON.stringify(match.state_snapshot), match.duration_sec||0]);
      const id = r.rows[0].id;
      for (const p of match.players) {
        await pgQ('INSERT INTO match_players (match_id,username,color,result) VALUES ($1,$2,$3,$4)',
          [id, p.username, p.color, p.result]);
      }
      return id;
    } catch { /* fall through */ }
  }
  const m = rj(FILES.matches);
  const rec = { id: m.length+1, ...match, finished_at: new Date().toISOString() };
  m.push(rec); wj(FILES.matches, m);
  return rec.id;
}

async function getMatchHistory(username, limit=20) {
  if (usePG && pool) {
    try {
      const r = await pgQ(
        `SELECT m.* FROM matches m JOIN match_players mp ON mp.match_id=m.id
         WHERE LOWER(mp.username)=LOWER($1) ORDER BY m.finished_at DESC LIMIT $2`,
        [username, limit]);
      return r.rows;
    } catch { /* fall through */ }
  }
  return rj(FILES.matches)
    .filter(m => m.players?.some(p => p.username?.toLowerCase() === username.toLowerCase()))
    .sort((a,b) => new Date(b.finished_at) - new Date(a.finished_at))
    .slice(0, limit);
}

async function getLeaderboard(limit=20) {
  if (usePG && pool) {
    try { const r = await pgQ('SELECT * FROM leaderboard LIMIT $1', [limit]); return r.rows; }
    catch { /* fall through */ }
  }
  return rj(FILES.users).map(u => ({
    username: u.username, wins: u.wins||0, losses: u.losses||0, draws: u.draws||0,
    total_games: (u.wins||0)+(u.losses||0)+(u.draws||0),
    win_rate: (u.wins||u.losses) ? Math.round((u.wins||0)/((u.wins||0)+(u.losses||0))*1000)/10 : 0,
    level: u.level||1, elo: u.elo||1200, coins: u.coins||0,
  })).sort((a,b) => (b.elo||0)-(a.elo||0)).slice(0, limit);
}

// ───────────── Friends ─────────────
async function addFriend(userA, userB) {
  if (usePG && pool) {
    try {
      await pgQ('INSERT INTO friends (user_a,user_b,status) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [userA, userB, 'accepted']);
      return true;
    } catch { /* fall through */ }
  }
  const f = rj(FILES.friends);
  if (!f.find(x => x.user_a === userA && x.user_b === userB)) {
    f.push({ user_a: userA, user_b: userB, status: 'accepted', created_at: new Date().toISOString() });
    wj(FILES.friends, f);
  }
  return true;
}

async function getFriends(username) {
  if (usePG && pool) {
    try {
      const r = await pgQ(
        `SELECT u.username,u.avatar,u.elo,u.level FROM friends f
         JOIN users u ON u.username = CASE WHEN f.user_a=$1 THEN f.user_b ELSE f.user_a END
         WHERE (f.user_a=$1 OR f.user_b=$1) AND f.status='accepted'`,
        [username]);
      return r.rows;
    } catch { /* fall through */ }
  }
  const f = rj(FILES.friends);
  const names = f.filter(x => (x.user_a === username || x.user_b === username) && x.status === 'accepted')
    .map(x => x.user_a === username ? x.user_b : x.user_a);
  const users = rj(FILES.users);
  return names.map(n => users.find(u => u.username === n)).filter(Boolean)
    .map(u => ({ username: u.username, avatar: u.avatar, elo: u.elo||1200, level: u.level||1 }));
}

// ───────────── Achievements ─────────────
const ACHIEVEMENTS = [
  { id: 'first_win',   name: 'أول انتصار',     icon: '🏆', desc: 'اربح أول مباراة',     check: u => u.wins >= 1 },
  { id: 'ten_wins',    name: 'محارب',          icon: '⚔️', desc: 'اربح 10 مباريات',      check: u => u.wins >= 10 },
  { id: 'fifty_wins',  name: 'بطل',            icon: '👑', desc: 'اربح 50 مباراة',       check: u => u.wins >= 50 },
  { id: 'chess_master',name: 'أستاذ شطرنج',     icon: '♟️', desc: 'صل إلى Elo 1500',     check: u => u.elo >= 1500 },
  { id: 'grandmaster', name: 'أستاذ كبير',     icon: '🎖️', desc: 'صل إلى Elo 2000',     check: u => u.elo >= 2000 },
  { id: 'social',      name: 'اجتماعي',        icon: '🤝', desc: 'أضف 3 أصدقاء',         check: (u, friends) => friends >= 3 },
  { id: 'level_10',    name: 'خبير',           icon: '⭐', desc: 'صل للمستوى 10',         check: u => u.level >= 10 },
];

async function getAchievements(username) {
  const user = await findUser(username);
  if (!user) return [];
  const friends = await getFriends(username);
  return ACHIEVEMENTS.filter(a => a.check({ wins: user.wins||0, elo: user.elo||1200, level: user.level||1 }, friends.length));
}

module.exports = {
  initPg, findUser, createUser, updateUserStats, safeUser,
  saveMatch, getMatchHistory, getLeaderboard,
  addFriend, getFriends, getAchievements, ACHIEVEMENTS,
  isPG: () => usePG,
};
