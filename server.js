/**
 * server.js — Warhex Arena Pro (Production)
 *
 * Full multiplayer gaming backend:
 *  • PostgreSQL with migrations + JSON fallback
 *  • JWT auth with bcrypt + refresh tokens
 *  • Socket.IO real-time rooms, matchmaking, AI play
 *  • WebRTC signalling with Metered.ca TURN
 *  • Rate limiting, helmet, compression, logging
 *  • Friends, leaderboard, achievements, Elo
 */
require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');

const logger = require('./src/logger');
const db = require('./src/db');
const auth = require('./src/auth');
const { getIceServers } = require('./src/turn');
const rooms = require('./src/rooms');
const aiChess = require('./src/ai-chess');

// ──────────────── Init ────────────────
const PORT = process.env.PORT || 3000;
db.initPg();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CLIENT_ORIGIN || '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 1e6,
  pingInterval: 10000,
  pingTimeout: 5000,
});

// ──────────────── Middleware ────────────────
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({ origin: process.env.CLIENT_ORIGIN || '*' }));
app.use(compression());
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use(morgan('tiny', { stream: { write: m => logger.info(m.trim()) } }));

const authLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000'),
  max: 30, message: { error: 'طلبات كثيرة، حاول لاحقًا' },
});
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, max: parseInt(process.env.RATE_LIMIT_MAX || '100'),
  message: { error: 'طلبات كثيرة' },
});
app.use('/api/', apiLimiter);
app.use('/api/login', authLimiter);
app.use('/api/register', authLimiter);

// ──────────────── REST API ────────────────
app.get('/api/health', (_, res) => res.json({
  ok: true, db: db.isPG() ? 'postgresql' : 'json', ts: Date.now(),
}));

app.get('/api/ice-servers', (req, res) => {
  const userId = req.query.userId || 'guest';
  res.json({ iceServers: getIceServers(userId) });
});

app.post('/api/register', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (username.length < 3 || username.length > 32) return res.status(400).json({ error: 'الاسم لازم 3-32 حرف' });
    if (password.length < 4) return res.status(400).json({ error: 'كلمة المرور قصيرة جدًا' });
    if (await db.findUser(username)) return res.status(409).json({ error: 'الاسم مستخدم بالفعل' });
    const hash = auth.hashPassword(password);
    const user = await db.createUser(username, hash);
    const token = auth.signToken(username);
    const refresh = auth.signRefreshToken(username);
    res.json({ token, refreshToken: refresh, user: await db.safeUser(user) });
  } catch (e) {
    logger.error('Register error', { error: e.message });
    res.status(500).json({ error: 'خطأ في الخادم' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const user = await db.findUser(username);
    if (!user || !auth.checkPassword(password, user.password_hash || user.password)) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
    }
    const token = auth.signToken(username);
    const refresh = auth.signRefreshToken(username);
    await db.updateUserStats(username, {});
    res.json({ token, refreshToken: refresh, user: await db.safeUser(user) });
  } catch (e) {
    logger.error('Login error', { error: e.message });
    res.status(500).json({ error: 'خطأ في الخادم' });
  }
});

app.post('/api/refresh', (req, res) => {
  const rt = req.body.refreshToken;
  const username = auth.verifyRefreshToken(rt);
  if (!username) return res.status(401).json({ error: 'refresh token غير صالح' });
  const token = auth.signToken(username);
  res.json({ token });
});

app.get('/api/profile', async (req, res) => {
  const decoded = auth.verifyToken(req.headers.authorization?.replace('Bearer ', ''));
  if (!decoded) return res.status(401).json({ error: 'غير مصرح' });
  const user = await db.findUser(decoded.username);
  if (!user) return res.status(404).json({ error: 'غير موجود' });
  res.json({ user: await db.safeUser(user) });
});

app.get('/api/leaderboard', async (_, res) => {
  res.json({ leaderboard: await db.getLeaderboard(20) });
});

app.get('/api/history/:username', async (req, res) => {
  res.json({ history: await db.getMatchHistory(req.params.username, 20) });
});

app.get('/api/friends/:username', async (req, res) => {
  res.json({ friends: await db.getFriends(req.params.username) });
});

app.post('/api/friends/add', async (req, res) => {
  const decoded = auth.verifyToken(req.headers.authorization?.replace('Bearer ', ''));
  if (!decoded) return res.status(401).json({ error: 'غير مصرح' });
  const { friendName } = req.body;
  if (!friendName) return res.status(400).json({ error: 'اكتب اسم الصديق' });
  const friend = await db.findUser(friendName);
  if (!friend) return res.status(404).json({ error: 'المستخدم غير موجود' });
  await db.addFriend(decoded.username, friendName);
  res.json({ ok: true });
});

app.get('/api/achievements/:username', async (req, res) => {
  res.json({ achievements: await db.getAchievements(req.params.username) });
});

// ──────────────── Socket.IO ────────────────
io.on('connection', (socket) => {
  logger.info('Socket connected', { id: socket.id });

  socket.on('session:auth', (token) => {
    const decoded = auth.verifyToken(token);
    if (!decoded) return socket.emit('session:auth:error', 'توكن غير صالح');
    socket.data.username = decoded.username;
    socket.emit('session:auth:ok', { username: decoded.username, socketId: socket.id });
  });

  // Rooms
  socket.on('room:create', (data) => rooms.createRoom(io, socket, data));
  socket.on('room:join', (code) => rooms.joinRoom(io, socket, code));
  socket.on('room:leave', () => rooms.leaveRoom(io, socket));
  socket.on('room:chat', (text) => {
    const code = rooms.socketToRoom.get(socket.id);
    const room = rooms.rooms.get(code);
    if (!room || !text) return;
    room.chat.push({ sender: socket.data.username, text: String(text).slice(0, 500), ts: Date.now() });
    rooms.emitRoom(io, room);
  });
  socket.on('player:ready', () => {
    const code = rooms.socketToRoom.get(socket.id);
    const room = rooms.rooms.get(code);
    if (!room) return;
    const p = room.players.find(x => x.socketId === socket.id);
    if (p) p.ready = !p.ready;
    rooms.emitRoom(io, room);
  });

  // Game start
  socket.on('game:start', () => {
    const code = rooms.socketToRoom.get(socket.id);
    const room = rooms.rooms.get(code);
    if (!room || room.hostId !== socket.id) return;
    if (room.players.length < 2) return socket.emit('room:error', 'لازم لاعبين على الأقل');
    room.startedAt = Date.now();
    room.finished = false;
    room.gameState = null;
    rooms.emitRoom(io, room);
    io.to(room.code).emit('game:start', { gameType: room.gameType, players: room.players });
  });

  // Game state sync
  socket.on('game:state', (state) => {
    const code = rooms.socketToRoom.get(socket.id);
    const room = rooms.rooms.get(code);
    if (!room || room.hostId !== socket.id) return;
    room.gameState = state;
    rooms.emitRoom(io, room);
    if (state.winner) rooms.finishMatch(room);
  });

  // Game action relay
  socket.on('game:action', (payload) => {
    const code = rooms.socketToRoom.get(socket.id);
    const room = rooms.rooms.get(code);
    if (!room) return;
    io.to(room.hostId).emit('game:action', { ...payload, senderSocketId: socket.id, sender: socket.data.username });
    socket.to(room.code).emit('game:action', { ...payload, senderSocketId: socket.id, sender: socket.data.username });
  });

  // AI move request
  socket.on('ai:move', ({ gameState, difficulty }) => {
    if (!socket.data.username) return;
    try {
      const move = aiChess.getBestMove(gameState, difficulty || 'medium');
      socket.emit('ai:move', { move });
    } catch (e) {
      logger.error('AI move error', { error: e.message });
      socket.emit('ai:move', { move: null });
    }
  });

  // Matchmaking
  socket.on('matchmaking:join', (gameType) => rooms.joinQueue(io, socket, gameType));
  socket.on('matchmaking:leave', () => rooms.leaveQueue(io, socket));

  // WebRTC signalling
  socket.on('rtc:signal', ({ to, data }) => {
    if (!to || !data) return;
    io.to(to).emit('rtc:signal', { from: socket.id, data, sender: socket.data.username });
  });
  socket.on('rtc:join', () => {
    const code = rooms.socketToRoom.get(socket.id);
    const room = rooms.rooms.get(code);
    if (!room) return;
    socket.to(room.code).emit('rtc:user-joined', { socketId: socket.id, username: socket.data.username });
  });

  // Friends — online status
  socket.on('friend:invite', ({ toUsername, gameType }) => {
    if (!socket.data.username) return;
    // Find if friend is online
    for (const [id, s] of io.sockets.sockets) {
      if (s.data.username === toUsername) {
        s.emit('friend:invite-received', { from: socket.data.username, gameType });
        break;
      }
    }
  });

  // Disconnect
  socket.on('disconnect', () => {
    logger.info('Socket disconnected', { id: socket.id });
    rooms.handleDisconnect(io, socket);
  });
});

// ──────────────── SPA fallback ────────────────
app.get('*', (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ──────────────── Error handler ────────────────
app.use((err, req, res, next) => {
  logger.error('Unhandled error', { error: err.message, path: req.path });
  res.status(500).json({ error: 'خطأ داخلي في الخادم' });
});

server.listen(PORT, () => {
  logger.info(`\n  ⚔  Warhex Arena Pro  —  http://localhost:${PORT}`);
  logger.info(`  DB: ${db.isPG() ? 'PostgreSQL' : 'JSON fallback'}  |  ENV: ${process.env.NODE_ENV || 'development'}\n`);
});
