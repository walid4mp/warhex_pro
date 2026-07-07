/**
 * rooms.js — Room management and matchmaking for Socket.IO.
 *
 * Exports functions used by server.js to manage:
 *  - Room creation/joining/leaving
 *  - Player ready states
 *  - Game state sync (host-authoritative)
 *  - Matchmaking queue (random match)
 *  - Disconnection handling + forfeit
 */
const crypto = require('crypto');
const logger = require('./logger');
const db = require('./db');
const { calcElo } = require('./auth');

const rooms = new Map();
const socketToRoom = new Map();
const matchmakingQueue = []; // [{socketId, username, gameType}]

function roomSnapshot(room) {
  return {
    code: room.code, name: room.name, gameType: room.gameType,
    hostId: room.hostId, players: room.players,
    chat: room.chat.slice(-50), gameState: room.gameState || null,
    startedAt: room.startedAt || null,
  };
}

function emitRoom(io, room) {
  io.to(room.code).emit('room:update', roomSnapshot(room));
}

function createRoom(io, socket, { gameType, name, isPrivate }) {
  if (!socket.data.username) return;
  const code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
  const room = {
    code, name: name || `${gameType} room`, gameType: gameType || 'chess',
    hostId: socket.id, isPrivate: isPrivate !== false,
    players: [{ socketId: socket.id, username: socket.data.username, ready: false }],
    chat: [{ sender: 'System', text: `تم إنشاء غرفة ${gameType}`, ts: Date.now() }],
    gameState: null, startedAt: null, finished: false,
  };
  rooms.set(code, room);
  socket.join(code);
  socketToRoom.set(socket.id, code);
  emitRoom(io, room);
  logger.info('Room created', { code, gameType, host: socket.data.username });
}

function joinRoom(io, socket, code) {
  if (!socket.data.username) return;
  const room = rooms.get(String(code || '').toUpperCase());
  if (!room) return socket.emit('room:error', 'الغرفة غير موجودة');
  const maxPlayers = { chess: 2, ludo: 4, jackaroo: 4, warhex: 2, connect4: 2 }[room.gameType] || 4;
  if (room.players.length >= maxPlayers) return socket.emit('room:error', 'الغرفة ممتلئة');
  if (room.players.some(p => p.username === socket.data.username)) return;
  room.players.push({ socketId: socket.id, username: socket.data.username, ready: false });
  room.chat.push({ sender: 'System', text: `${socket.data.username} دخل الغرفة`, ts: Date.now() });
  socket.join(room.code);
  socketToRoom.set(socket.id, room.code);
  emitRoom(io, room);
  logger.info('Player joined room', { code, user: socket.data.username });
}

function leaveRoom(io, socket) {
  const code = socketToRoom.get(socket.id);
  if (!code) return;
  const room = rooms.get(code);
  socketToRoom.delete(socket.id);
  if (!room) return;
  room.players = room.players.filter(p => p.socketId !== socket.id);
  if (room.players.length === 0) {
    rooms.delete(code);
    logger.info('Room deleted (empty)', { code });
    return;
  }
  if (room.hostId === socket.id) room.hostId = room.players[0].socketId;
  room.chat.push({ sender: 'System', text: `${socket.data.username || 'لاعب'} غادر`, ts: Date.now() });
  // Forfeit if game in progress
  if (room.gameState && !room.gameState.winner) {
    handleForfeit(io, room, socket.data.username);
  }
  emitRoom(io, room);
}

function handleForfeit(io, room, leftUsername) {
  const remaining = room.players[0];
  room.gameState.winner = 'forfeit';
  room.gameState.winnerUsername = remaining?.username || null;
  if (!room.gameState.playerColors) room.gameState.playerColors = {};
  room.gameState.playerColors[leftUsername] = 'forfeit_loser';
  if (remaining) room.gameState.playerColors[remaining.username] = 'forfeit_winner';
  finishMatch(room);
  io.to(room.code).emit('game:forfeit', { winner: remaining?.username, loser: leftUsername });
}

async function finishMatch(room) {
  if (!room.gameState || room.finished) return;
  room.finished = true;
  const gs = room.gameState;
  const winnerUser = gs.winnerUsername || gs.winner;
  const isDraw = gs.winner === 'draw' || !gs.winner;

  const allNames = Object.keys(gs.playerColors || {});
  const playerList = room.players.length > 0 ? room.players : allNames.map(n => ({ username: n }));

  // Get Elos for Elo calculation
  const elos = {};
  for (const p of playerList) {
    const u = await db.findUser(p.username);
    elos[p.username] = u?.elo || 1200;
  }

  const players = [];
  for (const p of playerList) {
    const isWinner = p.username === winnerUser || gs.winner === (gs.playerColors?.[p.username]);
    const result = isDraw ? 'draw' : isWinner ? 'win' : 'loss';
    players.push({
      username: p.username,
      color: gs.playerColors?.[p.username] || p.color || null,
      result,
    });
  }

  // Calculate Elo changes
  const eloDeltas = {};
  if (players.length === 2 && !isDraw) {
    const [p1, p2] = players;
    const winner = p1.result === 'win' ? p1 : p2;
    const loser = p1.result === 'loss' ? p1 : p2;
    const newWinnerElo = calcElo(elos[winner.username], elos[loser.username], 1);
    const newLoserElo = calcElo(elos[loser.username], elos[winner.username], 0);
    eloDeltas[winner.username] = newWinnerElo - elos[winner.username];
    eloDeltas[loser.username] = newLoserElo - elos[loser.username];
  }

  const matchId = await db.saveMatch({
    game_type: room.gameType, room_code: room.code, players, winner: winnerUser,
    state_snapshot: gs, duration_sec: room.startedAt ? Math.floor((Date.now()-room.startedAt)/1000) : 0,
  });

  for (const p of players) {
    await db.updateUserStats(p.username, {
      win: p.result === 'win', loss: p.result === 'loss', draw: p.result === 'draw',
      xpGain: p.result === 'win' ? 100 : p.result === 'draw' ? 30 : 10,
      eloDelta: eloDeltas[p.username] || 0,
    });
  }

  logger.info('Match saved', { id: matchId, game: room.gameType, winner: winnerUser || 'draw' });
}

// ───────────── Matchmaking ─────────────
function joinQueue(io, socket, gameType) {
  if (!socket.data.username) return;
  // Check if already in queue
  const existing = matchmakingQueue.find(q => q.socketId === socket.id);
  if (existing) return;

  // Try to find a match
  const opponent = matchmakingQueue.find(q => q.gameType === gameType && q.socketId !== socket.id);
  if (opponent) {
    // Match found!
    matchmakingQueue.splice(matchmakingQueue.indexOf(opponent), 1);
    // Create a room and notify both
    const code = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
    const room = {
      code, name: 'مباراة عشوائية', gameType, hostId: socket.id, isPrivate: false,
      players: [
        { socketId: socket.id, username: socket.data.username, ready: true },
        { socketId: opponent.socketId, username: opponent.username, ready: true },
      ],
      chat: [{ sender: 'System', text: 'مباراة عشوائية بدأت!', ts: Date.now() }],
      gameState: null, startedAt: null, finished: false, isMatchmaking: true,
    };
    rooms.set(code, room);
    socket.join(code);
    socketToRoom.set(socket.id, code);
    io.to(opponent.socketId).socketsJoin(code);
    socketToRoom.set(opponent.socketId, code);
    emitRoom(io, room);
    io.to(socket.id).emit('matchmaking:found', { code, opponent: opponent.username });
    io.to(opponent.socketId).emit('matchmaking:found', { code, opponent: socket.data.username });
    logger.info('Matchmaking match created', { code, p1: socket.data.username, p2: opponent.username });
  } else {
    // Add to queue
    matchmakingQueue.push({ socketId: socket.id, username: socket.data.username, gameType });
    io.to(socket.id).emit('matchmaking:searching');
    logger.info('Player in matchmaking queue', { user: socket.data.username, gameType });
  }
}

function leaveQueue(io, socket) {
  const idx = matchmakingQueue.findIndex(q => q.socketId === socket.id);
  if (idx >= 0) {
    matchmakingQueue.splice(idx, 1);
    io.to(socket.id).emit('matchmaking:cancelled');
    logger.info('Player left queue', { user: socket.data.username });
  }
}

function handleDisconnect(io, socket) {
  leaveRoom(io, socket);
  leaveQueue(io, socket);
}

module.exports = {
  rooms, socketToRoom, matchmakingQueue,
  roomSnapshot, emitRoom, createRoom, joinRoom, leaveRoom,
  finishMatch, joinQueue, leaveQueue, handleDisconnect,
};
