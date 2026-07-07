/**
 * app.js — Chess Arena Pro main client logic.
 *
 * Manages: loading screen, auth, lobby, game modes, full-screen game view,
 * voice chat, sound effects, matchmaking, AI play, social features.
 */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

const state = {
  token: localStorage.getItem('warhex_token') || '',
  user: JSON.parse(localStorage.getItem('warhex_user') || 'null'),
  socket: null,
  room: null,
  selectedGame: 'chess',
  selectedMode: null,
  aiDifficulty: 'medium',
  voiceActive: false,
  micMuted: false,
  speakerMuted: false,
  gameMode: null, // 'local' | 'online' | 'random' | 'ai'
  timers: { white: 600, black: 600 }, // 10 min each
  timerInterval: null,
  lastMove: null,
};

// ═══════════════════════════════════════
//  LOADING SCREEN
// ═══════════════════════════════════════
function runLoadingScreen() {
  const bar = $('#loadingBar');
  const pct = $('#loadingPercent');
  const status = $('#loadingStatus');
  let progress = 0;
  const steps = ['تحميل المحرك…', 'تجهيز الرقعة…', 'ربط الخادم…', 'جاهز!'];

  const interval = setInterval(() => {
    progress += Math.random() * 15 + 5;
    if (progress >= 100) {
      progress = 100;
      clearInterval(interval);
      setTimeout(() => {
        $('#loadingScreen').classList.add('fade-out');
        setTimeout(() => {
          $('#loadingScreen').style.display = 'none';
          showAuthOrApp();
        }, 600);
      }, 400);
    }
    bar.style.width = progress + '%';
    pct.textContent = Math.floor(progress) + '%';
    status.textContent = steps[Math.min(3, Math.floor(progress / 25))];
  }, 200);
}

function showAuthOrApp() {
  if (state.token && state.user) {
    // Verify token
    api('/api/profile', null, 'GET').then(data => {
      state.user = data.user;
      localStorage.setItem('warhex_user', JSON.stringify(state.user));
      showLobby();
      connectSocket();
    }).catch(() => {
      state.token = ''; state.user = null;
      localStorage.removeItem('warhex_token');
      localStorage.removeItem('warhex_user');
      showAuth();
    });
  } else {
    showAuth();
  }
}

// ═══════════════════════════════════════
//  AUTH SCREEN
// ═══════════════════════════════════════
function showAuth() {
  $('#authScreen').classList.remove('hidden');
  $('#lobbyScreen').classList.add('hidden');
}

function showLobby() {
  $('#authScreen').classList.add('hidden');
  $('#lobbyScreen').classList.remove('hidden');
  renderLobbyUser();
}

function renderLobbyUser() {
  if (!state.user) return;
  $('#userAvatar').textContent = state.user.avatar || '♞';
  $('#userWins').textContent = state.user.wins || 0;
  $('#userElo').textContent = state.user.elo || 1200;
  $('#userLevel').textContent = state.user.level || 1;
}

// Tab switching
$$('.auth-tab').forEach(tab => {
  tab.onclick = () => {
    $$('.auth-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    const target = tab.dataset.tab;
    $('#loginForm').classList.toggle('hidden', target !== 'login');
    $('#registerForm').classList.toggle('hidden', target !== 'register');
  };
});

function togglePassword(btn) {
  const input = btn.parentElement.querySelector('input');
  input.type = input.type === 'password' ? 'text' : 'password';
  btn.textContent = input.type === 'password' ? '👁' : '🙈';
}
window.togglePassword = togglePassword;

function showAuthError(id, msg) {
  const el = $(id);
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 4000);
}

function setBtnLoading(btn, loading) {
  const text = btn.querySelector('.btn-text');
  const loader = btn.querySelector('.btn-loader');
  if (loading) { text.classList.add('hidden'); loader.classList.remove('hidden'); btn.disabled = true; }
  else { text.classList.remove('hidden'); loader.classList.add('hidden'); btn.disabled = false; }
}

async function handleLogin() {
  const username = $('#loginUser').value.trim();
  const password = $('#loginPass').value;
  if (!username || !password) return showAuthError('#loginError', 'املأ الحقول');
  setBtnLoading($('#loginBtn'), true);
  SoundFX.click();
  try {
    const data = await api('/api/login', { username, password });
    setUserSession(data);
  } catch (e) {
    showAuthError('#loginError', e.message);
    SoundFX.error();
  } finally {
    setBtnLoading($('#loginBtn'), false);
  }
}

async function handleRegister() {
  const username = $('#registerUser').value.trim();
  const password = $('#registerPass').value;
  if (!username || !password) return showAuthError('#registerError', 'املأ الحقول');
  setBtnLoading($('#registerBtn'), true);
  SoundFX.click();
  try {
    const data = await api('/api/register', { username, password });
    setUserSession(data);
  } catch (e) {
    showAuthError('#registerError', e.message);
    SoundFX.error();
  } finally {
    setBtnLoading($('#registerBtn'), false);
  }
}

function setUserSession(payload) {
  state.token = payload.token;
  state.user = payload.user;
  localStorage.setItem('warhex_token', state.token);
  localStorage.setItem('warhex_user', JSON.stringify(state.user));
  showLobby();
  connectSocket();
  toast('مرحبًا ' + state.user.username + '! 🎉', 'success');
  SoundFX.win();
}

function logout() {
  VoiceChat.stop();
  if (state.socket) state.socket.disconnect();
  localStorage.removeItem('warhex_token');
  localStorage.removeItem('warhex_user');
  state.token = ''; state.user = null; state.room = null;
  showAuth();
}

// ═══════════════════════════════════════
//  API HELPER
// ═══════════════════════════════════════
async function api(path, body, method = 'POST') {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  if (state.token) opts.headers['Authorization'] = 'Bearer ' + state.token;
  const r = await fetch(path, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || 'خطأ');
  return j;
}

// ═══════════════════════════════════════
//  SOCKET
// ═══════════════════════════════════════
function connectSocket() {
  if (state.socket) state.socket.disconnect();
  state.socket = io();

  state.socket.on('connect', () => {
    state.socket.emit('session:auth', state.token);
    VoiceChat.init(state.socket);
  });

  state.socket.on('session:auth:ok', (payload) => {
    if (state.user) {
      state.user.username = payload.username;
      localStorage.setItem('warhex_user', JSON.stringify(state.user));
    }
  });

  state.socket.on('session:auth:error', () => logout());

  state.socket.on('room:update', (room) => {
    state.room = room;
    if (state.gameMode === 'online' || state.gameMode === 'random') {
      renderGameViewChat();
      if (state.voiceActive) VoiceChat.syncPeers(room.players.map(p => p.socketId));
    }
  });

  state.socket.on('room:error', (msg) => { toast(msg, 'error'); SoundFX.error(); });

  state.socket.on('game:start', () => {
    if (state.room && state.gameMode !== 'ai' && state.gameMode !== 'local') {
      const game = createGame(state.room.gameType, state.room.players);
      state.room.gameState = game;
      if (isHost()) state.socket.emit('game:state', game);
      enterGameView();
    }
  });

  state.socket.on('game:action', (payload) => {
    if (!state.room?.gameState) return;
    if (isHost() && payload.senderSocketId !== state.socket.id) {
      const next = applyGameAction(JSON.parse(JSON.stringify(state.room.gameState)), payload.action, payload.sender);
      if (next) {
        state.room.gameState = next;
        state.socket.emit('game:state', next);
        renderGameInView();
      }
    }
  });

  state.socket.on('game:forfeit', ({ winner, loser }) => {
    toast(`${loser} غادر — ${winner} فاز!`, 'info');
    SoundFX.win();
  });

  state.socket.on('matchmaking:searching', () => {
    $('#matchmakingOverlay').classList.remove('hidden');
    startMmTimer();
  });

  state.socket.on('matchmaking:found', ({ code, opponent }) => {
    stopMmTimer();
    $('#matchmakingOverlay').classList.add('hidden');
    state.gameMode = 'random';
    toast('تم العثور على لاعب: ' + opponent + ' ⚔', 'success');
    SoundFX.notify();
  });

  state.socket.on('ai:move', ({ move }) => {
    if (!move || !state.room?.gameState) return;
    const next = applyGameAction(JSON.parse(JSON.stringify(state.room.gameState)), { kind: 'move', from: move.from, to: move.to }, '__AI__');
    if (next) {
      state.room.gameState = next;
      renderGameInView();
      checkGameEnd();
    }
  });

  state.socket.on('friend:invite-received', ({ from, gameType }) => {
    toast(`${from} دعاك للعب ${gameLabel(gameType)}!`, 'info');
    SoundFX.notify();
  });
}

function isHost() { return state.room && state.socket && state.room.hostId === state.socket.id; }
function me() { return state.user?.username; }

// ═══════════════════════════════════════
//  GAME MODE SELECTION
// ═══════════════════════════════════════
$$('.mode-card').forEach(card => {
  card.onclick = () => {
    SoundFX.click();
    state.selectedMode = card.dataset.mode;
    openGameSelect(card.dataset.mode);
  };
});

function openGameSelect(mode) {
  const panel = $('#gameSelectPanel');
  panel.classList.remove('hidden');
  $('#aiDifficultyPanel').classList.add('hidden');
  $('#onlinePanel').classList.add('hidden');
  $('#gameSelectTitle').textContent = {
    local: 'لعب محلي — اختر اللعبة', online: 'لعب أونلاين — اختر اللعبة',
    random: 'مباراة عشوائية — اختر اللعبة', ai: 'ضد الذكاء الاصطناعي',
  }[mode] || 'اختر اللعبة';

  if (mode === 'ai') $('#aiDifficultyPanel').classList.remove('hidden');
  if (mode === 'online') $('#onlinePanel').classList.remove('hidden');
}

window.closeGameSelect = function() { $('#gameSelectPanel').classList.add('hidden'); };

$$('.gs-btn').forEach(btn => {
  btn.onclick = () => {
    $$('.gs-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    state.selectedGame = btn.dataset.game;
    SoundFX.click();
  };
});

$$('.diff-btn').forEach(btn => {
  btn.onclick = () => {
    $$('.diff-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    state.aiDifficulty = btn.dataset.diff;
    SoundFX.click();
  };
});

// Start game button — determine mode and start
$('#createRoomBtn').onclick = () => {
  if (state.selectedMode === 'online') {
    state.socket?.emit('room:create', { gameType: state.selectedGame, name: $('#roomNameInput').value || `${state.selectedGame} room` });
    closeGameSelect();
  }
};

$('#joinRoomBtn').onclick = () => {
  if (state.selectedMode === 'online') {
    state.socket?.emit('room:join', $('#roomCodeInput').value.trim().toUpperCase());
    closeGameSelect();
  }
};

// Double-click on game select to start (for local, random, ai)
$('.gs-btn').parentElement.addEventListener('dblclick', () => {
  startSelectedMode();
});

// Also add a "start" button after game selection
function startSelectedMode() {
  closeGameSelect();
  if (state.selectedMode === 'local') startLocalGame();
  else if (state.selectedMode === 'random') startRandomMatch();
  else if (state.selectedMode === 'ai') startAIGame();
}

function startLocalGame() {
  state.gameMode = 'local';
  const players = [
    { username: 'لاعب 1', socketId: 'local1' },
    { username: 'لاعب 2', socketId: 'local2' },
  ];
  const game = createGame(state.selectedGame, players);
  state.room = { code: 'LOCAL', gameType: state.selectedGame, players, gameState: game, hostId: 'local1', chat: [] };
  enterGameView();
  toast('لعب محلي — اللاعبان على نفس الجهاز', 'info');
}

function startRandomMatch() {
  state.gameMode = 'random';
  state.socket?.emit('matchmaking:join', state.selectedGame);
}

function startAIGame() {
  state.gameMode = 'ai';
  const players = [
    { username: me() || 'أنت', socketId: 'self' },
    { username: 'AI (' + state.aiDifficulty + ')', socketId: 'ai' },
  ];
  const game = createGame(state.selectedGame, players);
  state.room = { code: 'AI', gameType: state.selectedGame, players, gameState: game, hostId: 'self', chat: [] };
  enterGameView();
  toast('ضد الذكاء الاصطناعي — مستوى: ' + state.aiDifficulty, 'info');
}

// ═══════════════════════════════════════
//  MATCHMAKING
// ═══════════════════════════════════════
let mmStartTime = 0, mmTimerInt = null;
function startMmTimer() {
  mmStartTime = Date.now();
  mmTimerInt = setInterval(() => {
    const elapsed = Math.floor((Date.now() - mmStartTime) / 1000);
    const m = String(Math.floor(elapsed / 60)).padStart(2, '0');
    const s = String(elapsed % 60).padStart(2, '0');
    $('#mmTimer').textContent = `${m}:${s}`;
  }, 500);
}
function stopMmTimer() { if (mmTimerInt) clearInterval(mmTimerInt); mmTimerInt = null; }

$('#mmCancelBtn').onclick = () => {
  state.socket?.emit('matchmaking:leave');
  stopMmTimer();
  $('#matchmakingOverlay').classList.add('hidden');
};

// ═══════════════════════════════════════
//  GAME VIEW (Full Screen)
// ═══════════════════════════════════════
function enterGameView() {
  $('#lobbyScreen').classList.add('hidden');
  $('#authScreen').classList.add('hidden');
  $('#gameView').classList.remove('hidden');

  const gt = state.room?.gameType || state.selectedGame;
  $('#gvGameType').textContent = gameLabel(gt);
  $('#gvRoomCode').textContent = state.room?.code !== 'LOCAL' && state.room?.code !== 'AI' ? 'كود: ' + state.room.code : '';
  $('#opponentName').textContent = state.room?.players[1]?.username || 'الخصم';
  $('#selfName').textContent = me() || 'أنت';
  $('#selfAvatar').textContent = state.user?.avatar || '♞';
  $('#selfElo').textContent = 'Elo: ' + (state.user?.elo || 1200);

  startTimer();
  renderGameInView();
}

function exitGameView() {
  if (state.gameMode === 'online' || state.gameMode === 'random') {
    VoiceChat.stop();
    state.voiceActive = false;
    state.socket?.emit('room:leave');
  }
  stopTimer();
  state.room = null;
  state.gameMode = null;
  $('#gameView').classList.add('hidden');
  $('#lobbyScreen').classList.remove('hidden');
  renderLobbyUser();
}

$('#gvExitBtn').onclick = exitGameView;

function renderGameInView() {
  if (!state.room?.gameState) {
    $('#gameMount').innerHTML = '<div class="muted" style="padding:40px;text-align:center">في انتظار بدء المباراة…</div>';
    return;
  }
  const game = state.room.gameState;
  const playFn = getPlayFunction();
  if (game.type === 'chess') ChessEngine.renderChess(game, getMyName(), playFn);
  else if (game.type === 'ludo') LudoEngine.renderLudo(game, getMyName(), playFn);
  else if (game.type === 'jackaroo') JackarooEngine.renderJackaroo(game, getMyName(), playFn);
  else if (game.type === 'warhex') WarhexEngine.renderWarhex(game, getMyName(), playFn);
  else if (game.type === 'connect4') Connect4Engine.renderConnect4(game, getMyName(), playFn);

  // Update move log
  if (game.logs) {
    $('#gvMoveLog').innerHTML = game.logs.slice(0, 20).map(l => `<div class="log-item">${l}</div>`).join('');
  }

  // Update turn indicator
  updateTurnIndicator();
}

function getMyName() {
  if (state.gameMode === 'local') return state.room.gameState.turn === 'white' ? 'لاعب 1' : 'لاعب 2';
  if (state.gameMode === 'ai') return me() || 'أنت';
  return me();
}

function getPlayFunction() {
  return (action) => {
    if (state.gameMode === 'local') {
      const next = applyGameAction(JSON.parse(JSON.stringify(state.room.gameState)), action, getMyName());
      if (next) { state.room.gameState = next; renderGameInView(); checkGameEnd(); }
    } else if (state.gameMode === 'ai') {
      const next = applyGameAction(JSON.parse(JSON.stringify(state.room.gameState)), action, me() || 'أنت');
      if (next) {
        state.room.gameState = next;
        renderGameInView();
        checkGameEnd();
        // If game not over and it's AI's turn, request AI move
        if (!next.winner && next.turn !== (state.room.gameState.playerColors?.[me()] || 'white')) {
          setTimeout(() => {
            state.socket?.emit('ai:move', { gameState: next, difficulty: state.aiDifficulty });
          }, 500);
        }
      }
    } else {
      // Online / random — host-authoritative
      if (isHost()) {
        const next = applyGameAction(JSON.parse(JSON.stringify(state.room.gameState)), action, me());
        if (next) { state.room.gameState = next; state.socket.emit('game:state', next); renderGameInView(); checkGameEnd(); }
      } else {
        state.socket.emit('game:action', { type: 'game', action });
      }
    }
  };
}

function checkGameEnd() {
  const game = state.room?.gameState;
  if (!game || !game.winner) return;
  stopTimer();
  if (game.winner === 'draw') {
    toast('تعادل!', 'info');
    SoundFX.notify();
  } else {
    const winnerName = game.winnerUsername || game.winner;
    const isMyWin = state.gameMode === 'local' ? false :
      state.gameMode === 'ai' ? winnerName === (me() || 'أنت') :
      winnerName === me();
    if (isMyWin) { toast('🎉 فزت!', 'success'); SoundFX.win(); }
    else { toast('💀 خسرت', 'error'); SoundFX.lose(); }
    SoundFX.vibrate(200);
  }
}

function updateTurnIndicator() {
  const game = state.room?.gameState;
  if (!game) return;
  const myTurn = game.turn === (game.playerColors?.[me()] || game.turn === 'white' && state.gameMode !== 'local');
  const turnText = game.winner ? (game.winner === 'draw' ? 'تعادل' : 'انتهت') :
    (state.gameMode === 'local' ? 'دور: ' + (game.turn === 'white' ? 'لاعب 1' : 'لاعب 2') :
     myTurn ? 'دورك' : 'دور الخصم');
  $('#turnText').textContent = turnText;
  $('#turnIndicator').classList.toggle('my-turn', myTurn && !game.winner);
}

// ═══════════════════════════════════════
//  TIMERS
// ═══════════════════════════════════════
function startTimer() {
  state.timers = { white: 600, black: 600 };
  stopTimer();
  state.timerInterval = setInterval(() => {
    const game = state.room?.gameState;
    if (!game || game.winner) return;
    const side = game.turn === 'white' ? 'white' : 'black';
    state.timers[side]--;
    if (state.timers[side] <= 0) { state.timers[side] = 0; stopTimer(); }
    updateTimerDisplay();
  }, 1000);
}

function stopTimer() { if (state.timerInterval) clearInterval(state.timerInterval); state.timerInterval = null; }

function updateTimerDisplay() {
  const fmt = s => `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;
  $('#selfTimer').textContent = fmt(state.timers.white);
  $('#opponentTimer').textContent = fmt(state.timers.black);
  const game = state.room?.gameState;
  $('#selfTimer').classList.toggle('active', game?.turn === 'white' && !game?.winner);
  $('#opponentTimer').classList.toggle('active', game?.turn === 'black' && !game?.winner);
  if (state.timers.white < 30) $('#selfTimer').classList.add('warning');
  if (state.timers.black < 30) $('#opponentTimer').classList.add('warning');
}

// ═══════════════════════════════════════
//  VOICE CONTROLS
// ═══════════════════════════════════════
$('#micToggleBtn').onclick = async () => {
  try {
    if (state.voiceActive) {
      VoiceChat.stop();
      state.voiceActive = false;
      $('#micToggleBtn').classList.remove('active');
      toast('تم إيقاف المايك', 'info');
    } else {
      await VoiceChat.start();
      state.voiceActive = true;
      $('#micToggleBtn').classList.add('active');
      if (state.room) VoiceChat.syncPeers(state.room.players.map(p => p.socketId));
      toast('تم تشغيل المايك 🎤', 'success');
    }
  } catch (e) { toast('تعذر تشغيل المايك: ' + e.message, 'error'); }
};

$('#muteToggleBtn').onclick = () => {
  const muted = VoiceChat.toggleSpeakerMute();
  $('#muteToggleBtn').classList.toggle('muted', muted);
  toast(muted ? 'تم كتم الصوت' : 'تم تشغيل الصوت', 'info');
};

// Speaking indicator loop
setInterval(() => {
  if (state.voiceActive) {
    const speaking = VoiceChat.checkSpeaking();
    $('#speakingIndicator').classList.toggle('active', speaking);
  }
}, 200);

// ═══════════════════════════════════════
//  CHAT
// ═══════════════════════════════════════
function renderGameViewChat() {
  if (!state.room) return;
  const msgs = state.room.chat || [];
  $('#gvChatMessages').innerHTML = msgs.slice(-30).map(c =>
    `<div class="chat-msg"><b>${c.sender}:</b> ${c.text}</div>`
  ).join('');
  const box = $('#gvChatMessages');
  box.scrollTop = box.scrollHeight;
}

$('#gvChatSend').onclick = () => {
  const v = $('#gvChatInput').value.trim();
  if (v) { state.socket?.emit('room:chat', v); $('#gvChatInput').value = ''; }
};

$('#gvChatInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('#gvChatSend').click();
});

// ═══════════════════════════════════════
//  GAME ENGINE HELPERS
// ═══════════════════════════════════════
function gameLabel(type) {
  return { chess: '♟ شطرنج', ludo: '🎲 لودو', jackaroo: '🃏 جاكارو', warhex: '⬡ Warhex', connect4: '🔴 Connect 4' }[type] || type;
}

function createGame(type, players) {
  if (type === 'chess') return ChessEngine.createChess(players);
  if (type === 'ludo') return LudoEngine.createLudo(players);
  if (type === 'jackaroo') return JackarooEngine.createJackaroo(players);
  if (type === 'warhex') return WarhexEngine.createWarhex(players);
  if (type === 'connect4') return Connect4Engine.createConnect4(players);
  return null;
}

function applyGameAction(game, action, actor) {
  if (!game) return null;
  if (game.type === 'chess') return ChessEngine.applyChessAction(game, action, actor);
  if (game.type === 'ludo') return LudoEngine.applyLudoAction(game, action, actor);
  if (game.type === 'jackaroo') return JackarooEngine.applyJackarooAction(game, action, actor);
  if (game.type === 'warhex') return WarhexEngine.applyWarhexAction(game, action, actor);
  if (game.type === 'connect4') return Connect4Engine.applyConnect4Action(game, action, actor);
  return null;
}

// ═══════════════════════════════════════
//  LOBBY BUTTONS
// ═══════════════════════════════════════
$('#logoutBtn').onclick = logout;
$('#loginBtn').onclick = handleLogin;
$('#registerBtn').onclick = handleRegister;

$('#leaderboardBtn').onclick = async () => {
  SoundFX.click();
  try {
    const data = await api('/api/leaderboard', null, 'GET');
    let html = '<table class="lb-table"><tr><th>#</th><th>اللاعب</th><th>Elo</th><th>فوز</th><th>خسارة</th><th>نسبة</th></tr>';
    (data.leaderboard || []).forEach((p, i) => {
      html += `<tr><td>${i+1}</td><td>${p.username}</td><td>${p.elo||0}</td><td>${p.wins}</td><td>${p.losses}</td><td>${p.win_rate||0}%</td></tr>`;
    });
    html += '</table>';
    showModal('🏆 المتصدرون', html);
  } catch (e) { toast(e.message, 'error'); }
};

$('#historyBtn').onclick = async () => {
  SoundFX.click();
  if (!state.user) return;
  try {
    const data = await api(`/api/history/${state.user.username}`, null, 'GET');
    const hist = data.history || [];
    if (!hist.length) return showModal('📜 سجل المباريات', '<p class="muted">لا توجد مباريات سابقة</p>');
    let html = '<div class="history-list">';
    hist.forEach(m => {
      const date = new Date(m.finished_at).toLocaleString('ar');
      const players = (m.players||[]).map(p => `${p.username}(${p.result})`).join(' vs ');
      html += `<div class="history-item"><b>${gameLabel(m.game_type)}</b> — ${m.winner?'فائز: '+m.winner:'تعادل'}<br><small class="muted">${players}</small><br><small class="muted">${date}</small></div>`;
    });
    html += '</div>';
    showModal('📜 سجل المباريات', html);
  } catch (e) { toast(e.message, 'error'); }
};

$('#friendsBtn').onclick = async () => {
  SoundFX.click();
  if (!state.user) return;
  try {
    const data = await api(`/api/friends/${state.user.username}`, null, 'GET');
    let html = '<div style="margin-bottom:12px"><input id="friendAddInput" placeholder="اسم الصديق" style="width:70%;padding:8px;background:rgba(0,0,0,.3);border:1px solid var(--glass-border);border-radius:8px;color:var(--text)"><button onclick="addFriend()" style="padding:8px 14px;background:var(--accent);border:none;border-radius:8px;color:#fff;cursor:pointer">إضافة</button></div>';
    html += '<div class="history-list">';
    (data.friends||[]).forEach(f => {
      html += `<div class="history-item"><b>${f.avatar||'👤'} ${f.username}</b><br><small class="muted">Elo: ${f.elo||1200} • مستوى: ${f.level||1}</small></div>`;
    });
    if (!data.friends?.length) html += '<p class="muted">لا أصدقاء بعد — أضف صديقًا!</p>';
    html += '</div>';
    showModal('👥 أصدقائي', html);
  } catch (e) { toast(e.message, 'error'); }
};

window.addFriend = async () => {
  const name = $('#friendAddInput')?.value.trim();
  if (!name) return;
  try {
    await api('/api/friends/add', { friendName: name });
    toast('تمت إضافة الصديق ✓', 'success');
    $('#friendsBtn').click();
  } catch (e) { toast(e.message, 'error'); }
};

$('#achievementsBtn').onclick = async () => {
  SoundFX.click();
  if (!state.user) return;
  try {
    const data = await api(`/api/achievements/${state.user.username}`, null, 'GET');
    const all = db_achievements;
    const unlocked = new Set((data.achievements||[]).map(a => a.id));
    let html = '<div>';
    all.forEach(a => {
      const isUnlocked = unlocked.has(a.id);
      html += `<div class="achievement-item ${isUnlocked?'unlocked':'locked'}"><span class="ach-icon">${a.icon}</span><div><b>${a.name}</b><br><small class="muted">${a.desc}</small></div>${isUnlocked?'✓':''}</div>`;
    });
    html += '</div>';
    showModal('🎖️ الإنجازات', html);
  } catch (e) { toast(e.message, 'error'); }
};

// Hardcoded achievement list for display
const db_achievements = [
  { id: 'first_win', name: 'أول انتصار', icon: '🏆', desc: 'اربح أول مباراة' },
  { id: 'ten_wins', name: 'محارب', icon: '⚔️', desc: 'اربح 10 مباريات' },
  { id: 'fifty_wins', name: 'بطل', icon: '👑', desc: 'اربح 50 مباراة' },
  { id: 'chess_master', name: 'أستاذ شطرنج', icon: '♟️', desc: 'صل إلى Elo 1500' },
  { id: 'grandmaster', name: 'أستاذ كبير', icon: '🎖️', desc: 'صل إلى Elo 2000' },
  { id: 'social', name: 'اجتماعي', icon: '🤝', desc: 'أضف 3 أصدقاء' },
  { id: 'level_10', name: 'خبير', icon: '⭐', desc: 'صل للمستوى 10' },
];

// ═══════════════════════════════════════
//  MODAL & TOAST
// ═══════════════════════════════════════
function showModal(title, body) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = body;
  $('#modal').classList.remove('hidden');
}
window.closeModal = () => $('#modal').classList.add('hidden');

function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toastContainer').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, 3000);
}

// ═══════════════════════════════════════
//  START
// ═══════════════════════════════════════
// Add start button to game select panel
const startBtn = document.createElement('button');
startBtn.className = 'auth-btn';
startBtn.textContent = 'ابدأ اللعب ▶';
startBtn.style.marginTop = '10px';
startBtn.onclick = startSelectedMode;
$('#gameSelectPanel .panel-card').insertBefore(startBtn, $('.panel-close'));

// Run loading screen on page load
runLoadingScreen();
