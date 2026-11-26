/**
 * server.js — Premium 3D Multiplayer Chess (single-file)
 * Run: npm i express socket.io chess.js && node server.js
 */
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const { Chess } = require('chess.js');

const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

/* ---------------- IN-MEMORY STORES ---------------- */
const users = new Map();      // id -> user
const usernames = new Map();  // lowercase username -> id
const emails = new Map();     // lowercase email -> id
const tokens = new Map();     // token -> userId
const games = new Map();      // gameId -> game
const roomCodes = new Map();  // code -> gameId
const matchHistory = new Map(); // userId -> [entries]

const hash = (p) => crypto.createHash('sha256').update(p + '::chess3d').digest('hex');
const publicUser = (u, viewer) => ({
  id: u.id, username: u.username,
  rating: u.rating, wins: u.wins, losses: u.losses, draws: u.draws,
  status: u.online ? 'online' : 'offline',
  isFriend: viewer ? u.friends.has(viewer) : false,
  hasRequested: viewer ? u.requests.has(viewer) : false,
});

function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  const id = tokens.get(t);
  if (!id) return res.status(401).json({ error: 'Unauthorized' });
  req.user = users.get(id);
  next();
}

/* ---------------- AUTH ---------------- */
app.post('/api/register', (req, res) => {
  const { email, username, password } = req.body || {};
  if (!email || !username || !password) return res.status(400).json({ error: 'Missing fields' });
  if (username.length < 3) return res.status(400).json({ error: 'Username too short' });
  if (password.length < 6) return res.status(400).json({ error: 'Password too short' });
  if (usernames.has(username.toLowerCase())) return res.status(400).json({ error: 'Username taken' });
  if (emails.has(email.toLowerCase())) return res.status(400).json({ error: 'Email already used' });
  const id = crypto.randomUUID();
  const user = {
    id, email: email.toLowerCase(), username,
    passwordHash: hash(password),
    rating: 1200, wins: 0, losses: 0, draws: 0,
    friends: new Set(), requests: new Set(),
    online: false, socketId: null,
  };
  users.set(id, user);
  usernames.set(username.toLowerCase(), id);
  emails.set(email.toLowerCase(), id);
  const token = crypto.randomUUID();
  tokens.set(token, id);
  res.json({ token, user: publicUser(user) });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const id = emails.get((email || '').toLowerCase());
  const u = id ? users.get(id) : null;
  if (!u || u.passwordHash !== hash(password)) return res.status(401).json({ error: 'Invalid credentials' });
  const token = crypto.randomUUID();
  tokens.set(token, id);
  res.json({ token, user: publicUser(u) });
});

app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));
app.post('/api/logout', auth, (req, res) => {
  tokens.delete((req.headers.authorization || '').replace('Bearer ', ''));
  res.json({ ok: true });
});

/* ---------------- FRIENDS ---------------- */
app.get('/api/users/search', auth, (req, res) => {
  const id = usernames.get((req.query.username || '').toLowerCase());
  if (!id || id === req.user.id) return res.json({ results: [] });
  res.json({ results: [publicUser(users.get(id), req.user.id)] });
});

app.post('/api/friends/request', auth, (req, res) => {
  const t = users.get(req.body.userId);
  if (!t || t.id === req.user.id) return res.status(400).json({ error: 'Invalid' });
  if (req.user.friends.has(t.id)) return res.status(400).json({ error: 'Already friends' });
  t.requests.add(req.user.id);
  if (t.socketId) io.to(t.socketId).emit('friend-request', publicUser(req.user));
  res.json({ ok: true });
});

app.post('/api/friends/accept', auth, (req, res) => {
  const fromId = req.body.userId;
  if (!req.user.requests.has(fromId)) return res.status(400).json({ error: 'No request' });
  const from = users.get(fromId);
  req.user.requests.delete(fromId);
  req.user.friends.add(fromId);
  from.friends.add(req.user.id);
  if (from.socketId) {
    io.to(from.socketId).emit('friend-accepted', publicUser(req.user));
    io.to(from.socketId).emit('friends-updated');
  }
  if (req.user.socketId) io.to(req.user.socketId).emit('friends-updated');
  res.json({ ok: true });
});

app.post('/api/friends/reject', auth, (req, res) => {
  req.user.requests.delete(req.body.userId);
  res.json({ ok: true });
});

app.post('/api/friends/remove', auth, (req, res) => {
  const fId = req.body.userId;
  req.user.friends.delete(fId);
  const f = users.get(fId);
  if (f) {
    f.friends.delete(req.user.id);
    if (f.socketId) io.to(f.socketId).emit('friends-updated');
  }
  res.json({ ok: true });
});

app.get('/api/friends', auth, (req, res) => {
  const friends = [...req.user.friends].map(id => users.get(id)).filter(Boolean).map(u => publicUser(u, req.user.id));
  const requests = [...req.user.requests].map(id => users.get(id)).filter(Boolean).map(u => publicUser(u, req.user.id));
  res.json({ friends, requests });
});

app.get('/api/history', auth, (req, res) => {
  res.json({ matches: matchHistory.get(req.user.id) || [] });
});

/* ---------------- GAME SETUP ---------------- */
function makeGame(hostId, tc, colorPref) {
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  const id = crypto.randomUUID();
  const hostColor = colorPref === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : (colorPref || 'w');
  const game = {
    id, code,
    chess: new Chess(),
    host: hostId, guest: null,
    hostColor, guestColor: hostColor === 'w' ? 'b' : 'w',
    timeControl: tc || { initial: 600, increment: 0 },
    clocks: { w: (tc?.initial || 600) * 1000, b: (tc?.initial || 600) * 1000 },
    active: null, lastTick: null,
    status: 'waiting', moves: [],
  };
  games.set(id, game);
  roomCodes.set(code, id);
  return game;
}

app.post('/api/games/create', auth, (req, res) => {
  const { timeControl, colorPref } = req.body || {};
  const g = makeGame(req.user.id, timeControl, colorPref);
  res.json({ gameId: g.id, code: g.code, color: g.hostColor });
});

/* ---------------- SOCKET.IO ---------------- */
io.on('connection', (socket) => {
  socket.on('auth', ({ token }) => {
    const id = tokens.get(token);
    if (!id) return socket.emit('error', 'Invalid token');
    const user = users.get(id);
    socket.userId = id;
    socket.user = user;
    user.socketId = socket.id;
    user.online = true;
    for (const fid of user.friends) {
      const f = users.get(fid);
      if (f?.socketId) io.to(f.socketId).emit('friend-online', { id });
    }
  });

  socket.on('join-game', ({ code }) => {
    if (!socket.user) return socket.emit('error', 'Not authenticated');
    const gid = roomCodes.get(code);
    const game = gid ? games.get(gid) : null;
    if (!game) return socket.emit('error', 'Room not found');

    let color;
    if (game.host === socket.userId) color = game.hostColor;
    else if (game.guest === socket.userId) color = game.guestColor;
    else if (!game.guest) {
      game.guest = socket.userId;
      game.guestColor = game.hostColor === 'w' ? 'b' : 'w';
      color = game.guestColor;
    } else return socket.emit('error', 'Room full');

    socket.join(gid);
    socket.gameId = gid;
    socket.color = color;

    socket.emit('game-joined', {
      gameId: gid, code: game.code, color,
      fen: game.chess.fen(),
      hostColor: game.hostColor, guestColor: game.guestColor,
      host: publicUser(users.get(game.host)),
      guest: game.guest ? publicUser(users.get(game.guest)) : null,
      timeControl: game.timeControl,
      clocks: game.clocks, status: game.status,
    });

    if (game.guest && game.host) {
      io.to(gid).emit('opponent-joined', {
        host: publicUser(users.get(game.host)),
        guest: publicUser(users.get(game.guest)),
      });
      if (game.status === 'waiting') {
        game.status = 'active';
        game.active = 'w';
        game.lastTick = Date.now();
        io.to(gid).emit('game-start', {});
      }
    }
  });

  socket.on('move', ({ gameId, from, to, promotion }) => {
    const game = games.get(gameId);
    if (!game || game.status !== 'active') return;
    if (game.active !== socket.color) return socket.emit('error', 'Not your turn');
    let mv;
    try { mv = game.chess.move({ from, to, promotion: promotion || 'q' }); }
    catch (e) { return socket.emit('error', 'Illegal move'); }
    if (!mv) return socket.emit('error', 'Illegal move');

    game.clocks[game.active] += game.timeControl.increment * 1000;
    game.active = game.active === 'w' ? 'b' : 'w';
    game.lastTick = Date.now();
    game.moves.push(mv.san);

    io.to(gameId).emit('move', {
      from: mv.from, to: mv.to, piece: mv.piece, color: mv.color,
      promotion: mv.promotion, fen: game.chess.fen(),
      active: game.active, clocks: game.clocks,
    });
    checkEnd(game);
  });

  socket.on('resign', ({ gameId }) => {
    const game = games.get(gameId);
    if (!game) return;
    const winner = socket.color === 'w' ? 'b' : 'w';
    endGame(game, winner, 'resignation');
  });

  socket.on('draw-offer', ({ gameId }) => socket.to(gameId).emit('draw-offered'));
  socket.on('draw-accept', ({ gameId }) => {
    const game = games.get(gameId);
    if (game) endGame(game, null, 'agreement');
  });

  socket.on('chat', ({ gameId, text }) => {
    if (!socket.user || !text || text.length > 500) return;
    io.to(gameId).emit('chat', { from: socket.user.username, text });
  });

  socket.on('invite', ({ toUserId, code }) => {
    if (!socket.user) return;
    const to = users.get(toUserId);
    if (!to?.socketId) return socket.emit('error', 'Friend offline');
    io.to(to.socketId).emit('game-invite', {
      from: publicUser(socket.user), code,
    });
  });

  socket.on('disconnect', () => {
    if (!socket.user) return;
    socket.user.online = false;
    socket.user.socketId = null;
    for (const fid of socket.user.friends) {
      const f = users.get(fid);
      if (f?.socketId) io.to(f.socketId).emit('friend-offline', { id: socket.userId });
    }
    if (socket.gameId) socket.to(socket.gameId).emit('opponent-left');
  });
});

/* ---------------- GAME OVER HANDLING ---------------- */
function checkEnd(game) {
  const c = game.chess;
  if (!c.isGameOver()) return;
  let winner = null, reason = 'draw';
  if (c.isCheckmate()) { winner = c.turn() === 'w' ? 'b' : 'w'; reason = 'checkmate'; }
  else if (c.isStalemate()) reason = 'stalemate';
  else if (c.isThreefoldRepetition()) reason = 'threefold';
  else if (c.isInsufficientMaterial()) reason = 'insufficient';
  else if (c.isDrawByFiftyMoves()) reason = 'fifty-move';
  endGame(game, winner, reason);
}

function endGame(game, winner, reason) {
  if (game.status === 'ended') return;
  game.status = 'ended';
  const host = users.get(game.host);
  const guest = game.guest ? users.get(game.guest) : null;

  const K = 32;
  const rh = host.rating, rg = guest ? guest.rating : rh;
  const eh = 1 / (1 + 10 ** ((rg - rh) / 400));
  const hostWin = winner === game.hostColor;
  const guestWin = winner === game.guestColor;
  const sh = hostWin ? 1 : guestWin ? 0 : 0.5;
  const newRh = Math.round(rh + K * (sh - eh));
  const newRg = guest ? Math.round(rg + K * ((1 - sh) - (1 - eh))) : rg;

  if (hostWin) { host.wins++; guest && guest.losses++; }
  else if (guestWin) { host.losses++; guest && guest.wins++; }
  else { host.draws++; guest && guest.draws++; }
  host.rating = newRh;
  if (guest) guest.rating = newRg;

  const res = {
    winner, reason, pgn: game.chess.pgn(),
    hostColor: game.hostColor, guestColor: game.guestColor,
    hostRating: newRh, guestRating: newRg,
    hostDelta: newRh - rh, guestDelta: newRg - rg,
  };

  for (const uid of [game.host, game.guest]) {
    if (!uid) continue;
    const other = uid === game.host ? guest : host;
    const arr = matchHistory.get(uid) || [];
    arr.unshift({
      opponent: other ? other.username : 'AI',
      result: winner === null ? 'draw' : (uid === game.host ? (hostWin ? 'win' : 'loss') : (guestWin ? 'win' : 'loss')),
      reason, moves: game.moves.length, date: Date.now(),
    });
    matchHistory.set(uid, arr.slice(0, 50));
  }
  io.to(game.id).emit('game-over', res);
}

/* ---------------- CLOCK TICKER ---------------- */
setInterval(() => {
  const now = Date.now();
  for (const g of games.values()) {
    if (g.status !== 'active' || !g.active || !g.lastTick) continue;
    g.clocks[g.active] -= now - g.lastTick;
    g.lastTick = now;
    if (g.clocks[g.active] <= 0) {
      g.clocks[g.active] = 0;
      endGame(g, g.active === 'w' ? 'b' : 'w', 'timeout');
    } else {
      io.to(g.id).emit('clocks', g.clocks);
    }
  }
}, 1000);

/* ---------------- FRONTEND HTML ---------------- */
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Grandmaster · 3D Chess</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js"></script>
<script src="https://cdn.jsdelivr.net/npm/chess.js@0.10.3/chess.min.js"></script>
<script src="https://cdn.socket.io/4.7.2/socket.io.min.js"></script>
<style>
* { margin:0; padding:0; box-sizing:border-box; }
:root {
  --bg:#07070a; --bg2:#0e0e14; --card:rgba(255,255,255,0.04);
  --border:rgba(255,255,255,0.09); --gold:#d4af37; --gold2:#f5d876;
  --text:#ececec; --muted:#8a8a94; --danger:#dc2626; --ok:#22c55e;
}
html, body { height:100%; }
body {
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;
  background:radial-gradient(1200px 800px at 20% -10%,#1a1206 0%,transparent 50%),
             radial-gradient(1200px 800px at 100% 100%,#0a1520 0%,transparent 50%),
             var(--bg);
  color:var(--text); min-height:100vh; overflow-x:hidden;
}
.hidden { display:none !important; }
.screen { min-height:100vh; padding:20px; display:flex; flex-direction:column; }
.center { align-items:center; justify-content:center; }
.card {
  background:var(--card); backdrop-filter:blur(24px); -webkit-backdrop-filter:blur(24px);
  border:1px solid var(--border); border-radius:18px; padding:28px;
}
.btn {
  display:inline-flex; align-items:center; justify-content:center; gap:8px;
  background:linear-gradient(135deg,var(--gold),#b8941f);
  color:#0a0a0f; border:none; padding:11px 22px; border-radius:10px;
  font-weight:700; font-size:14px; cursor:pointer; transition:all .18s;
  letter-spacing:.2px;
}
.btn:hover { transform:translateY(-1px); box-shadow:0 10px 28px rgba(212,175,55,.35); }
.btn.ghost { background:transparent; color:var(--gold); border:1px solid rgba(212,175,55,.4); }
.btn.ghost:hover { background:rgba(212,175,55,.1); box-shadow:none; }
.btn.danger { background:#dc2626; color:#fff; }
.btn.small { padding:7px 13px; font-size:12px; border-radius:8px; }
.btn:disabled { opacity:.4; cursor:not-allowed; transform:none; box-shadow:none; }
.input {
  width:100%; padding:12px 14px; background:rgba(255,255,255,0.04);
  border:1px solid var(--border); border-radius:10px; color:var(--text);
  font-size:14px; font-family:inherit;
}
.input:focus { outline:none; border-color:var(--gold); }
label { display:block; font-size:12px; color:var(--muted); margin-bottom:6px; text-transform:uppercase; letter-spacing:1px; }
.field { margin-bottom:14px; }
.title { font-family:Georgia,serif; font-weight:900; font-size:42px; letter-spacing:-1px; margin-bottom:10px; }
.title span { background:linear-gradient(135deg,var(--gold2),var(--gold)); -webkit-background-clip:text; background-clip:text; color:transparent; }
.subtitle { color:var(--muted); margin-bottom:26px; font-size:15px; }
.err { color:var(--danger); font-size:13px; margin-top:8px; min-height:18px; }
.row { display:flex; gap:12px; align-items:center; }
.col { display:flex; flex-direction:column; gap:12px; }

/* Header */
.header {
  display:flex; align-items:center; justify-content:space-between;
  padding:14px 22px; border-bottom:1px solid var(--border);
  background:rgba(7,7,10,0.85); backdrop-filter:blur(20px);
  position:sticky; top:0; z-index:50;
}
.logo { font-family:Georgia,serif; font-weight:900; font-size:20px; }
.logo span { color:var(--gold); }
.user-chip { display:flex; align-items:center; gap:10px; padding:6px 12px 6px 6px; border-radius:100px; background:rgba(255,255,255,0.05); border:1px solid var(--border); }
.avatar { width:34px; height:34px; border-radius:50%; background:linear-gradient(135deg,var(--gold),#8a6b1f); display:flex; align-items:center; justify-content:center; font-weight:800; color:#0a0a0f; font-size:14px; }
.avatar.lg { width:64px; height:64px; font-size:24px; }

/* Dashboard */
.dash { display:grid; grid-template-columns:280px 1fr; gap:20px; padding:20px; max-width:1400px; margin:0 auto; width:100%; flex:1; }
.panel { background:var(--card); border:1px solid var(--border); border-radius:16px; padding:20px; backdrop-filter:blur(20px); }
.panel h3 { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:1.5px; margin-bottom:14px; }
.friend-item { display:flex; align-items:center; gap:10px; padding:9px; border-radius:10px; transition:background .15s; }
.friend-item:hover { background:rgba(255,255,255,0.04); }
.status-dot { width:8px; height:8px; border-radius:50%; background:#555; }
.status-dot.online { background:var(--ok); box-shadow:0 0 8px var(--ok); }
.friend-name { flex:1; font-size:14px; }
.play-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:14px; }
.play-card {
  background:linear-gradient(160deg,rgba(212,175,55,0.08),rgba(255,255,255,0.02));
  border:1px solid rgba(212,175,55,0.22); border-radius:14px; padding:22px 18px;
  cursor:pointer; transition:all .18s;
}
.play-card:hover { transform:translateY(-2px); border-color:var(--gold); box-shadow:0 12px 40px rgba(212,175,55,0.15); }
.play-card h4 { font-size:16px; margin-bottom:6px; font-weight:700; }
.play-card p { font-size:12px; color:var(--muted); }

/* Game */
.game { display:grid; grid-template-columns:1fr 340px; gap:16px; padding:16px; max-width:1500px; margin:0 auto; width:100%; flex:1; min-height:0; }
.board-wrap { position:relative; background:#050505; border-radius:16px; overflow:hidden; border:1px solid var(--border); min-height:500px; }
#three-canvas { width:100%; height:100%; display:block; }
.board-label { position:absolute; top:12px; left:12px; padding:6px 12px; background:rgba(0,0,0,0.6); border-radius:8px; font-size:12px; color:var(--gold); font-weight:600; letter-spacing:1px; }
.sidebar { display:flex; flex-direction:column; gap:12px; }
.player-row { display:flex; align-items:center; gap:10px; padding:12px; background:var(--card); border:1px solid var(--border); border-radius:12px; }
.player-row.active { border-color:var(--gold); box-shadow:0 0 20px rgba(212,175,55,0.15); }
.clock { font-family:'SF Mono',Menlo,monospace; font-size:20px; font-weight:800; margin-left:auto; padding:4px 12px; border-radius:8px; background:rgba(0,0,0,0.4); }
.clock.active { background:var(--gold); color:#0a0a0f; }
.chat-box { display:flex; flex-direction:column; gap:6px; height:180px; overflow-y:auto; padding:10px; background:rgba(0,0,0,0.3); border-radius:10px; font-size:13px; }
.chat-msg b { color:var(--gold); }
.game-actions { display:grid; grid-template-columns:1fr 1fr; gap:8px; }

/* Overlay */
.overlay {
  position:fixed; inset:0; background:rgba(0,0,0,0.85); backdrop-filter:blur(10px);
  display:flex; align-items:center; justify-content:center; z-index:200; padding:20px;
}
.result-card { text-align:center; max-width:400px; width:100%; }
.result-title { font-family:Georgia,serif; font-size:38px; font-weight:900; margin-bottom:6px; }
.result-title.win { color:var(--gold); }
.result-title.lose { color:var(--danger); }
.result-title.draw { color:var(--muted); }

/* Modal */
.modal { position:fixed; inset:0; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:100; padding:20px; }

/* Toast */
.toast { position:fixed; top:80px; right:20px; padding:12px 18px; background:rgba(20,20,20,0.95); border:1px solid var(--gold); border-radius:10px; font-size:13px; z-index:300; animation:slideIn .25s; }
@keyframes slideIn { from { transform:translateX(400px); opacity:0; } to { transform:translateX(0); opacity:1; } }

@media(max-width:900px) {
  .dash { grid-template-columns:1fr; }
  .game { grid-template-columns:1fr; }
  .board-wrap { min-height:400px; }
}
</style>
</head>
<body>

<!-- WELCOME -->
<div id="view-welcome" class="screen center">
  <div class="card" style="max-width:440px;text-align:center;">
    <div class="title"><span>Grandmaster</span></div>
    <div class="subtitle">Premium 3D Online Chess</div>
    <div class="col">
      <button class="btn" onclick="showView('register')">Create Account</button>
      <button class="btn ghost" onclick="showView('login')">Sign In</button>
    </div>
  </div>
</div>

<!-- REGISTER -->
<div id="view-register" class="screen center hidden">
  <div class="card" style="max-width:400px;width:100%;">
    <h2 style="margin-bottom:20px;font-family:Georgia,serif;">Create your account</h2>
    <div class="field"><label>Email</label><input class="input" id="reg-email" type="email" autocomplete="email"/></div>
    <div class="field"><label>Username</label><input class="input" id="reg-username" autocomplete="username"/></div>
    <div class="field"><label>Password</label><input class="input" id="reg-password" type="password" autocomplete="new-password"/></div>
    <div class="err" id="reg-err"></div>
    <button class="btn" style="width:100%;margin-top:10px;" onclick="register()">Create Account</button>
    <button class="btn ghost small" style="width:100%;margin-top:8px;" onclick="showView('login')">Already have an account?</button>
  </div>
</div>

<!-- LOGIN -->
<div id="view-login" class="screen center hidden">
  <div class="card" style="max-width:400px;width:100%;">
    <h2 style="margin-bottom:20px;font-family:Georgia,serif;">Welcome back</h2>
    <div class="field"><label>Email</label><input class="input" id="login-email" type="email" autocomplete="email"/></div>
    <div class="field"><label>Password</label><input class="input" id="login-password" type="password" autocomplete="current-password"/></div>
    <div class="err" id="login-err"></div>
    <button class="btn" style="width:100%;margin-top:10px;" onclick="login()">Sign In</button>
    <button class="btn ghost small" style="width:100%;margin-top:8px;" onclick="showView('register')">Create an account</button>
  </div>
</div>

<!-- DASHBOARD -->
<div id="view-dashboard" class="hidden" style="display:flex;flex-direction:column;min-height:100vh;">
  <div class="header">
    <div class="logo">Grand<span>master</span></div>
    <div class="row">
      <div class="user-chip">
        <div class="avatar" id="hdr-avatar">U</div>
        <div>
          <div style="font-size:13px;font-weight:700;" id="hdr-name">User</div>
          <div style="font-size:11px;color:var(--muted);" id="hdr-rating">1200</div>
        </div>
      </div>
      <button class="btn ghost small" onclick="logout()">Logout</button>
    </div>
  </div>
  <div class="dash">
    <div class="col">
      <div class="panel">
        <h3>Your Profile</h3>
        <div class="row" style="margin-bottom:14px;">
          <div class="avatar lg" id="profile-avatar">U</div>
          <div>
            <div style="font-weight:700;font-size:15px;" id="profile-name">User</div>
            <div style="color:var(--gold);font-weight:800;font-size:20px;" id="profile-rating">1200</div>
          </div>
        </div>
        <div class="row" style="justify-content:space-between;font-size:13px;color:var(--muted);">
          <div>W: <b style="color:var(--ok);" id="profile-wins">0</b></div>
          <div>L: <b style="color:var(--danger);" id="profile-losses">0</b></div>
          <div>D: <b id="profile-draws">0</b></div>
        </div>
      </div>
      <div class="panel">
        <h3>Friends</h3>
        <div id="friends-list"></div>
        <button class="btn ghost small" style="width:100%;margin-top:10px;" onclick="showSearch()">Search Players</button>
      </div>
      <div class="panel">
        <h3>Friend Requests</h3>
        <div id="requests-list"><div style="font-size:13px;color:var(--muted);">No pending requests</div></div>
      </div>
    </div>
    <div class="col">
      <div class="panel">
        <h3>Play</h3>
        <div class="play-grid">
          <div class="play-card" onclick="createGamePrompt()">
            <h4>♟ Play Online</h4>
            <p>Create a room and share the code</p>
          </div>
          <div class="play-card" onclick="joinGamePrompt()">
            <h4>🔗 Join Room</h4>
            <p>Enter a friend's room code</p>
          </div>
          <div class="play-card" onclick="startLocalGame('local')">
            <h4>👥 Local 2P</h4>
            <p>Play on the same device</p>
          </div>
          <div class="play-card" onclick="startLocalGame('ai')">
            <h4>🤖 Play vs AI</h4>
            <p>Practice against the computer</p>
          </div>
        </div>
      </div>
      <div class="panel">
        <h3>Recent Games</h3>
        <div id="history-list"><div style="font-size:13px;color:var(--muted);">No games yet</div></div>
      </div>
    </div>
  </div>
</div>

<!-- SEARCH PLAYERS -->
<div id="view-search" class="screen center hidden">
  <div class="card" style="max-width:500px;width:100%;">
    <h2 style="margin-bottom:16px;font-family:Georgia,serif;">Search Players</h2>
    <div class="row" style="margin-bottom:16px;">
      <input class="input" id="search-input" placeholder="Exact username"/>
      <button class="btn" onclick="searchPlayers()">Search</button>
    </div>
    <div id="search-results"></div>
    <button class="btn ghost small" style="width:100%;margin-top:16px;" onclick="showView('dashboard')">Back</button>
  </div>
</div>

<!-- GAME -->
<div id="view-game" class="hidden" style="display:flex;flex-direction:column;min-height:100vh;">
  <div class="header">
    <div class="logo">Grand<span>master</span></div>
    <div class="row">
      <div id="game-info" style="font-size:13px;color:var(--muted);"></div>
      <button class="btn ghost small" onclick="leaveGame()">Leave</button>
    </div>
  </div>
  <div class="game">
    <div class="board-wrap">
      <div class="board-label" id="board-label">WHITE TO MOVE</div>
      <div id="three-canvas"></div>
    </div>
    <div class="sidebar">
      <div class="player-row" id="row-opp">
        <div class="avatar" id="opp-avatar">?</div>
        <div>
          <div style="font-size:13px;font-weight:700;" id="opp-name">Waiting...</div>
          <div style="font-size:11px;color:var(--muted);" id="opp-rating"></div>
        </div>
        <div class="clock" id="opp-clock">--:--</div>
      </div>
      <div class="player-row" id="row-me">
        <div class="avatar" id="me-avatar">?</div>
        <div>
          <div style="font-size:13px;font-weight:700;" id="me-name">You</div>
          <div style="font-size:11px;color:var(--muted);" id="me-rating"></div>
        </div>
        <div class="clock" id="me-clock">--:--</div>
      </div>
      <div class="panel" style="flex:1;display:flex;flex-direction:column;min-height:0;">
        <h3>Chat</h3>
        <div class="chat-box" id="chat-box"></div>
        <div class="row" style="margin-top:8px;">
          <input class="input" id="chat-input" placeholder="Say hi..." onkeydown="if(event.key==='Enter')sendChat()"/>
          <button class="btn small" onclick="sendChat()">Send</button>
        </div>
      </div>
      <div class="game-actions">
        <button class="btn danger small" onclick="resign()">Resign</button>
        <button class="btn ghost small" onclick="offerDraw()">Offer Draw</button>
      </div>
    </div>
  </div>
</div>

<!-- OVERLAYS -->
<div id="overlay-result" class="overlay hidden">
  <div class="card result-card">
    <div class="result-title" id="result-title">YOU WON!</div>
    <div style="color:var(--muted);margin-bottom:20px;font-size:14px;" id="result-reason">by checkmate</div>
    <div style="font-size:13px;color:var(--muted);margin-bottom:20px;">
      Rating change: <span id="result-delta" style="color:var(--gold);font-weight:800;"></span>
    </div>
    <div class="col">
      <button class="btn" onclick="closeResult()">Return to Dashboard</button>
    </div>
  </div>
</div>

<div id="overlay-dialog" class="overlay hidden">
  <div class="card" style="max-width:400px;width:100%;">
    <h3 id="dlg-title" style="font-size:18px;margin-bottom:16px;font-family:Georgia,serif;"></h3>
    <div id="dlg-body"></div>
    <div class="row" style="margin-top:16px;justify-content:flex-end;">
      <button class="btn ghost small" onclick="closeDialog()">Cancel</button>
      <button class="btn small" id="dlg-confirm" style="display:none;"></button>
    </div>
  </div>
</div>

<script>
/* ==================== STATE ==================== */
const S = {
  user: null, token: null, socket: null,
  game: null, // { gameId, code, color, mode, chess }
  selected: null, legal: [],
  three: null, // { scene, camera, renderer, controls, piecesGroup, boardGroup, raycaster }
  lastFen: null,
};

/* ==================== API ==================== */
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  const r = await fetch(path, { ...opts, headers });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Request failed');
  return data;
}

/* ==================== UI HELPERS ==================== */
function showView(name) {
  ['welcome','register','login','dashboard','search','game'].forEach(v => {
    document.getElementById('view-' + v).classList.toggle('hidden', v !== name);
  });
}
function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}
function openDialog(title, bodyHtml, confirmLabel, onConfirm) {
  document.getElementById('dlg-title').textContent = title;
  document.getElementById('dlg-body').innerHTML = bodyHtml;
  const btn = document.getElementById('dlg-confirm');
  if (confirmLabel) {
    btn.style.display = '';
    btn.textContent = confirmLabel;
    btn.onclick = () => { onConfirm(); closeDialog(); };
  } else btn.style.display = 'none';
  document.getElementById('overlay-dialog').classList.remove('hidden');
}
function closeDialog() { document.getElementById('overlay-dialog').classList.add('hidden'); }

/* ==================== AUTH ==================== */
async function register() {
  const email = document.getElementById('reg-email').value.trim();
  const username = document.getElementById('reg-username').value.trim();
  const password = document.getElementById('reg-password').value;
  const err = document.getElementById('reg-err');
  err.textContent = '';
  try {
    const data = await api('/api/register', { method: 'POST', body: JSON.stringify({ email, username, password }) });
    onLoggedIn(data);
  } catch (e) { err.textContent = e.message; }
}
async function login() {
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  const err = document.getElementById('login-err');
  err.textContent = '';
  try {
    const data = await api('/api/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    onLoggedIn(data);
  } catch (e) { err.textContent = e.message; }
}
function onLoggedIn({ token, user }) {
  S.token = token; S.user = user;
  localStorage.setItem('chess_token', token);
  localStorage.setItem('chess_user', JSON.stringify(user));
  connectSocket();
  refreshDashboard();
  showView('dashboard');
}
function logout() {
  api('/api/logout', { method: 'POST' }).catch(()=>{});
  localStorage.clear();
  if (S.socket) S.socket.disconnect();
  S.token = null; S.user = null; S.socket = null;
  showView('welcome');
}

/* ==================== SOCKET ==================== */
function connectSocket() {
  if (S.socket) return;
  S.socket = io();
  S.socket.on('connect', () => S.socket.emit('auth', { token: S.token }));
  S.socket.on('error', (m) => toast(m));
  S.socket.on('friend-request', () => { toast('New friend request'); refreshDashboard(); });
  S.socket.on('friend-accepted', (u) => { toast(u.username + ' accepted your request'); refreshDashboard(); });
  S.socket.on('friend-online', () => refreshDashboard());
  S.socket.on('friend-offline', () => refreshDashboard());
  S.socket.on('friends-updated', () => refreshDashboard());
  S.socket.on('game-invite', ({ from, code }) => {
    openDialog('Game Invite', '<div style="font-size:14px;">' + escapeHtml(from.username) + ' invites you to play!</div>', 'Accept', () => {
      joinGame(code);
    });
  });
  S.socket.on('game-joined', onGameJoined);
  S.socket.on('opponent-joined', onOpponentJoined);
  S.socket.on('game-start', () => toast('Game started!'));
  S.socket.on('move', onMove);
  S.socket.on('clocks', (clocks) => { if (S.game) { S.game.clocks = clocks; renderClocks(); } });
  S.socket.on('game-over', onGameOver);
  S.socket.on('chat', (msg) => addChatMessage(msg));
  S.socket.on('draw-offered', () => {
    openDialog('Draw Offered', 'Your opponent offers a draw.', 'Accept', () => {
      S.socket.emit('draw-accept', { gameId: S.game.gameId });
    });
  });
  S.socket.on('opponent-left', () => toast('Opponent disconnected'));
}

/* ==================== DASHBOARD ==================== */
async function refreshDashboard() {
  if (!S.user) return;
  try {
    const me = await api('/api/me');
    S.user = me.user;
    document.getElementById('hdr-avatar').textContent = S.user.username[0].toUpperCase();
    document.getElementById('hdr-name').textContent = S.user.username;
    document.getElementById('hdr-rating').textContent = S.user.rating + ' Elo';
    document.getElementById('profile-avatar').textContent = S.user.username[0].toUpperCase();
    document.getElementById('profile-name').textContent = S.user.username;
    document.getElementById('profile-rating').textContent = S.user.rating;
    document.getElementById('profile-wins').textContent = S.user.wins;
    document.getElementById('profile-losses').textContent = S.user.losses;
    document.getElementById('profile-draws').textContent = S.user.draws;
    const f = await api('/api/friends');
    renderFriends(f.friends, f.requests);
    const h = await api('/api/history');
    renderHistory(h.matches);
  } catch(e) { if (e.message.includes('Unauthorized')) logout(); }
}
function renderFriends(friends, requests) {
  const fl = document.getElementById('friends-list');
  fl.innerHTML = friends.length ? friends.map(f =>
    '<div class="friend-item">' +
      '<div class="status-dot ' + (f.status === 'online' ? 'online' : '') + '"></div>' +
      '<div class="friend-name">' + escapeHtml(f.username) + '</div>' +
      '<button class="btn small ghost" onclick="inviteFriend(\'' + f.id + '\')">Invite</button>' +
      '<button class="btn small ghost" onclick="removeFriend(\'' + f.id + '\')">×</button>' +
    '</div>'
  ).join('') : '<div style="font-size:13px;color:var(--muted);">No friends yet</div>';

  const rl = document.getElementById('requests-list');
  rl.innerHTML = requests.length ? requests.map(r =>
    '<div class="friend-item">' +
      '<div class="friend-name">' + escapeHtml(r.username) + '</div>' +
      '<button class="btn small" onclick="acceptFriend(\'' + r.id + '\')">Accept</button>' +
      '<button class="btn small ghost" onclick="rejectFriend(\'' + r.id + '\')">×</button>' +
    '</div>'
  ).join('') : '<div style="font-size:13px;color:var(--muted);">No pending requests</div>';
}
function renderHistory(matches) {
  const hl = document.getElementById('history-list');
  hl.innerHTML = matches.length ? matches.map(m =>
    '<div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);font-size:13px;">' +
      '<span>vs ' + escapeHtml(m.opponent) + '</span>' +
      '<span style="color:' + (m.result === 'win' ? 'var(--ok)' : m.result === 'loss' ? 'var(--danger)' : 'var(--muted)') + ';font-weight:700;">' + m.result.toUpperCase() + '</span>' +
    '</div>'
  ).join('') : '<div style="font-size:13px;color:var(--muted);">No games yet</div>';
}

/* ==================== FRIEND ACTIONS ==================== */
async function acceptFriend(id) { await api('/api/friends/accept', { method: 'POST', body: JSON.stringify({ userId: id }) }); refreshDashboard(); }
async function rejectFriend(id) { await api('/api/friends/reject', { method: 'POST', body: JSON.stringify({ userId: id }) }); refreshDashboard(); }
async function removeFriend(id) { await api('/api/friends/remove', { method: 'POST', body: JSON.stringify({ userId: id }) }); refreshDashboard(); }
function inviteFriend(friendId) {
  api('/api/games/create', { method: 'POST', body: JSON.stringify({ timeControl: { initial: 600, increment: 0 }, colorPref: 'w' }) })
    .then(({ code }) => {
      S.socket.emit('invite', { toUserId: friendId, code });
      toast('Invite sent · Code: ' + code);
      joinGame(code);
    });
}
async function searchPlayers() {
  const username = document.getElementById('search-input').value.trim();
  if (!username) return;
  const data = await api('/api/users/search?username=' + encodeURIComponent(username));
  const results = document.getElementById('search-results');
  results.innerHTML = data.results.length ? data.results.map(u =>
    '<div class="friend-item" style="background:rgba(255,255,255,0.03);margin-bottom:8px;">' +
      '<div class="avatar">' + u.username[0].toUpperCase() + '</div>' +
      '<div class="friend-name">' + escapeHtml(u.username) + ' <span style="color:var(--muted);font-size:11px;">' + u.rating + '</span></div>' +
      (u.isFriend ? '<span style="color:var(--ok);font-size:12px;">Friends</span>' :
       u.hasRequested ? '<span style="color:var(--muted);font-size:12px;">Pending</span>' :
       '<button class="btn small" onclick="sendRequest(\'' + u.id + '\')">Add</button>') +
    '</div>'
  ).join('') : '<div style="font-size:13px;color:var(--muted);text-align:center;padding:20px;">No player found with that username</div>';
}
async function sendRequest(userId) {
  try { await api('/api/friends/request', { method: 'POST', body: JSON.stringify({ userId }) }); toast('Request sent'); searchPlayers(); }
  catch(e) { toast(e.message); }
}
function showSearch() { showView('search'); }

/* ==================== GAME CREATION ==================== */
function createGamePrompt() {
  const body = '<div class="field"><label>Time Control</label>' +
    '<select class="input" id="tc-select">' +
    '<option value="60,0">1+0 Bullet</option>' +
    '<option value="180,0">3+0 Blitz</option>' +
    '<option value="180,2">3+2 Blitz</option>' +
    '<option value="300,0">5+0 Blitz</option>' +
    '<option value="600,0" selected>10+0 Rapid</option>' +
    '<option value="900,10">15+10 Rapid</option>' +
    '<option value="1800,0">30+0 Classical</option>' +
    '</select></div>' +
    '<div class="field"><label>Play As</label>' +
    '<select class="input" id="color-select">' +
    '<option value="w" selected>White</option>' +
    '<option value="b">Black</option>' +
    '<option value="random">Random</option>' +
    '</select></div>';
  openDialog('Create Game Room', body, 'Create', async () => {
    const [initial, inc] = document.getElementById('tc-select').value.split(',').map(Number);
    const colorPref = document.getElementById('color-select').value;
    try {
      const data = await api('/api/games/create', {
        method: 'POST',
        body: JSON.stringify({ timeControl: { initial, increment: inc }, colorPref }),
      });
      joinGame(data.code);
      toast('Room code: ' + data.code);
    } catch(e) { toast(e.message); }
  });
}
function joinGamePrompt() {
  openDialog('Join Room', '<div class="field"><label>Room Code</label><input class="input" id="join-code" placeholder="ABC123" style="text-transform:uppercase;"></div>', 'Join', () => {
    const code = document.getElementById('join-code').value.trim().toUpperCase();
    if (code) joinGame(code);
  });
}
function joinGame(code) {
  if (!S.socket) return toast('Not connected');
  S.socket.emit('join-game', { code });
}

/* ==================== GAME STATE ==================== */
function onGameJoined(data) {
  S.game = {
    gameId: data.gameId, code: data.code, color: data.color,
    mode: 'online', chess: new Chess(data.fen),
    host: data.host, guest: data.guest,
    hostColor: data.hostColor, guestColor: data.guestColor,
    clocks: data.clocks,
  };
  S.selected = null; S.legal = [];
  showView('game');
  setupGameUI();
  renderBoard();
}
function onOpponentJoined({ host, guest }) {
  if (!S.game) return;
  S.game.host = host; S.game.guest = guest;
  renderPlayerHeaders();
}
function setupGameUI() {
  document.getElementById('chat-box').innerHTML = '';
  renderPlayerHeaders();
  initThree();
  updateTurnLabel();
  renderClocks();
}
function renderPlayerHeaders() {
  const g = S.game;
  const me = g.color === 'w' ? g.host : g.guest;
  const opp = g.color === 'w' ? g.guest : g.host;
  document.getElementById('me-avatar').textContent = me ? me.username[0].toUpperCase() : '?';
  document.getElementById('me-name').textContent = me ? me.username : 'You';
  document.getElementById('me-rating').textContent = me ? me.rating + ' Elo' : '';
  document.getElementById('opp-avatar').textContent = opp ? opp.username[0].toUpperCase() : '?';
  document.getElementById('opp-name').textContent = opp ? opp.username : 'Waiting...';
  document.getElementById('opp-rating').textContent = opp ? opp.rating + ' Elo' : '';
  document.getElementById('game-info').textContent = 'Room: ' + g.code + ' · You are ' + (g.color === 'w' ? 'White' : 'Black');
}
function onMove(data) {
  if (!S.game) return;
  S.game.chess.load(data.fen);
  S.game.clocks = data.clocks;
  S.selected = null; S.legal = [];
  updateTurnLabel();
  renderClocks();
  renderBoard();
}
function updateTurnLabel() {
  if (!S.game) return;
  const turn = S.game.chess.turn();
  const isMyTurn = (S.game.mode === 'online' ? turn === S.game.color : true);
  const label = isMyTurn ? (turn === 'w' ? 'WHITE TO MOVE — Your turn' : 'BLACK TO MOVE — Your turn')
                         : (turn === 'w' ? 'WHITE TO MOVE' : 'BLACK TO MOVE');
  document.getElementById('board-label').textContent = label;
}
function renderClocks() {
  if (!S.game || !S.game.clocks) return;
  const c = S.game.clocks;
  const meColor = S.game.color;
  const meTime = c[meColor], oppTime = c[meColor === 'w' ? 'b' : 'w'];
  document.getElementById('me-clock').textContent = fmt(meTime);
  document.getElementById('opp-clock').textContent = fmt(oppTime);
  const turn = S.game.chess.turn();
  document.getElementById('me-clock').classList.toggle('active', turn === meColor);
  document.getElementById('opp-clock').classList.toggle('active', turn !== meColor);
  document.getElementById('row-me').classList.toggle('active', turn === meColor);
  document.getElementById('row-opp').classList.toggle('active', turn !== meColor);
}
function fmt(ms) {
  ms = Math.max(0, ms);
  const s = Math.floor(ms / 1000);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function addChatMessage({ from, text }) {
  const box = document.getElementById('chat-box');
  const el = document.createElement('div');
  el.className = 'chat-msg';
  el.innerHTML = '<b>' + escapeHtml(from) + ':</b> ' + escapeHtml(text);
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
}
function sendChat() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if (!text || !S.game) return;
  if (S.game.mode === 'online') S.socket.emit('chat', { gameId: S.game.gameId, text });
  else addChatMessage({ from: 'You', text });
  input.value = '';
}
function resign() {
  if (S.game?.mode === 'online') {
    S.socket.emit('resign', { gameId: S.game.gameId });
  } else {
    endLocalGame(S.game.color === 'w' ? 'b' : 'w', 'resignation');
  }
}
function offerDraw() {
  if (S.game?.mode === 'online') S.socket.emit('draw-offer', { gameId: S.game.gameId });
}
function leaveGame() {
  S.game = null;
  if (S.three?.renderer) {
    S.three.renderer.dispose();
    S.three = null;
  }
  document.getElementById('three-canvas').innerHTML = '';
  refreshDashboard();
  showView('dashboard');
}
function onGameOver(res) {
  if (!S.game) return;
  const meColor = S.game.color;
  let title, delta;
  if (res.winner === null) { title = 'DRAW!'; delta = 0; }
  else if (res.winner === meColor) { title = 'YOU WON!'; delta = meColor === 'w' ? res.hostDelta : res.guestDelta; }
  else { title = 'YOU LOST'; delta = meColor === 'w' ? res.hostDelta : res.guestDelta; }
  document.getElementById('result-title').textContent = title;
  document.getElementById('result-title').className = 'result-title ' + (res.winner === null ? 'draw' : res.winner === meColor ? 'win' : 'lose');
  document.getElementById('result-reason').textContent = 'by ' + res.reason;
  document.getElementById('result-delta').textContent = (delta >= 0 ? '+' : '') + delta;
  document.getElementById('overlay-result').classList.remove('hidden');
}
function closeResult() {
  document.getElementById('overlay-result').classList.add('hidden');
  leaveGame();
}

/* ==================== LOCAL / AI MODE ==================== */
function startLocalGame(mode) {
  S.game = {
    mode, color: 'w',
    chess: new Chess(),
    clocks: null,
    host: S.user ? { username: S.user.username, rating: S.user.rating } : { username: 'White', rating: 0 },
    guest: mode === 'ai' ? { username: 'Computer', rating: 1000 } : { username: 'Player 2', rating: 0 },
    color: mode === 'ai' ? 'w' : null,
  };
  S.selected = null; S.legal = [];
  showView('game');
  document.getElementById('me-name').textContent = S.game.host.username;
  document.getElementById('opp-name').textContent = S.game.guest.username;
  document.getElementById('game-info').textContent = mode === 'ai' ? 'Practice vs AI' : 'Local 2-Player';
  document.getElementById('chat-box').innerHTML = '';
  initThree();
  updateTurnLabel();
  renderBoard();
  document.getElementById('me-clock').textContent = '--:--';
  document.getElementById('opp-clock').textContent = '--:--';
}
function endLocalGame(winner, reason) {
  document.getElementById('result-title').textContent = winner === null ? 'DRAW!' : (winner === 'w' ? 'WHITE WINS' : 'BLACK WINS');
  document.getElementById('result-title').className = 'result-title ' + (winner === null ? 'draw' : 'win');
  document.getElementById('result-reason').textContent = 'by ' + reason;
  document.getElementById('result-delta').textContent = '—';
  document.getElementById('overlay-result').classList.remove('hidden');
}
function aiMove() {
  if (!S.game || S.game.mode !== 'ai') return;
  const c = S.game.chess;
  if (c.game_over()) return;
  const moves = c.moves({ verbose: true });
  if (!moves.length) return;
  // Simple material-greedy: prefer captures, then random
  const captures = moves.filter(m => m.captured);
  const pick = captures.length ? captures[Math.floor(Math.random() * captures.length)]
                                : moves[Math.floor(Math.random() * moves.length)];
  c.move(pick);
  S.selected = null; S.legal = [];
  renderBoard();
  updateTurnLabel();
  checkLocalEnd();
}
function checkLocalEnd() {
  const c = S.game.chess;
  if (c.game_over()) {
    if (c.in_checkmate()) endLocalGame(c.turn() === 'w' ? 'b' : 'w', 'checkmate');
    else endLocalGame(null, 'draw');
  }
}

/* ==================== 3D RENDERING ==================== */
const FILES = ['a','b','c','d','e','f','g','h'];

function initThree() {
  const container = document.getElementById('three-canvas');
  container.innerHTML = '';
  const width = container.clientWidth;
  const height = container.clientHeight;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050505);
  scene.fog = new THREE.Fog(0x050505, 15, 30);

  const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 1000);
  camera.position.set(0, 9, 9);
  camera.lookAt(0, 0, 0);

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.appendChild(renderer.domElement);

  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enablePan = false;
  controls.minDistance = 6;
  controls.maxDistance = 18;
  controls.maxPolarAngle = Math.PI / 2.1;
  controls.target.set(0, 0, 0);

  // Lights
  scene.add(new THREE.AmbientLight(0xffffff, 0.4));
  const key = new THREE.DirectionalLight(0xfff5e0, 1.1);
  key.position.set(6, 14, 6);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -8; key.shadow.camera.right = 8;
  key.shadow.camera.top = 8; key.shadow.camera.bottom = -8;
  scene.add(key);
  const fill = new THREE.DirectionalLight(0x88aaff, 0.3);
  fill.position.set(-6, 8, -6);
  scene.add(fill);
  const rim = new THREE.PointLight(0xd4af37, 0.6, 30);
  rim.position.set(0, 12, 0);
  scene.add(rim);

  // Board
  const boardGroup = new THREE.Group();
  scene.add(boardGroup);
  const squares = [];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const isLight = (f + r) % 2 === 0;
      const geo = new THREE.BoxGeometry(1, 0.12, 1);
      const mat = new THREE.MeshStandardMaterial({
        color: isLight ? 0xe8d4b0 : 0x6b4423,
        roughness: 0.6, metalness: 0.15,
      });
      const sq = new THREE.Mesh(geo, mat);
      sq.position.set(f - 3.5, -0.06, r - 3.5);
      sq.receiveShadow = true;
      sq.userData = { type: 'square', file: f, rank: r };
      boardGroup.add(sq);
      squares.push(sq);
    }
  }
  // Border frame
  const frameGeo = new THREE.BoxGeometry(8.6, 0.3, 8.6);
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x1a0f08, roughness: 0.7, metalness: 0.3 });
  const frame = new THREE.Mesh(frameGeo, frameMat);
  frame.position.y = -0.2;
  frame.receiveShadow = true;
  boardGroup.add(frame);

  // Pieces group
  const piecesGroup = new THREE.Group();
  scene.add(piecesGroup);

  // Raycaster
  const raycaster = new THREE.Raycaster();
  const mouse = new THREE.Vector2();

  renderer.domElement.addEventListener('click', (e) => {
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    const hits = raycaster.intersectObjects([...squares, ...piecesGroup.children], true);
    if (hits.length) {
      let obj = hits[0].object;
      while (obj && !obj.userData.type) obj = obj.parent;
      if (obj?.userData.type === 'square') onSquareClick(obj.userData.file, obj.userData.rank);
    }
  });

  S.three = { scene, camera, renderer, controls, boardGroup, piecesGroup, raycaster };

  // Animation loop
  const animate = () => {
    requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  };
  animate();

  window.addEventListener('resize', () => {
    if (!S.three) return;
    const w = container.clientWidth, h = container.clientHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });
}

function createPieceMesh(type, color) {
  const group = new THREE.Group();
  const mainColor = color === 'w' ? 0xf2eee2 : 0x1a1a1a;
  const accentColor = color === 'w' ? 0xd9d0b8 : 0x2e2e2e;
  const mat = new THREE.MeshStandardMaterial({ color: mainColor, roughness: 0.35, metalness: 0.35 });
  const accentMat = new THREE.MeshStandardMaterial({ color: accentColor, roughness: 0.5, metalness: 0.4 });

  // Base
  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.4, 0.14, 24), accentMat);
  base.position.y = 0.07;
  group.add(base);

  if (type === 'p') {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.24, 0.32, 20), mat);
    b.position.y = 0.3; group.add(b);
    const h = new THREE.Mesh(new THREE.SphereGeometry(0.19, 20, 14), mat);
    h.position.y = 0.52; group.add(h);
  } else if (type === 'r') {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.3, 0.5, 20), mat);
    b.position.y = 0.39; group.add(b);
    const top = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.28, 0.12, 20), accentMat);
    top.position.y = 0.7; group.add(top);
    for (let i = 0; i < 4; i++) {
      const cren = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.14, 0.12), mat);
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      cren.position.set(Math.cos(a) * 0.22, 0.83, Math.sin(a) * 0.22);
      group.add(cren);
    }
  } else if (type === 'n') {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.28, 0.4, 20), mat);
    body.position.y = 0.34; group.add(body);
    const neck = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.28, 0.3), mat);
    neck.position.set(0, 0.6, 0.04);
    neck.rotation.x = -0.25; group.add(neck);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.24, 0.36), mat);
    head.position.set(0, 0.78, 0.14);
    head.rotation.x = -0.45; group.add(head);
    const muzzle = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.1, 0.14), accentMat);
    muzzle.position.set(0, 0.76, 0.32); group.add(muzzle);
  } else if (type === 'b') {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.26, 0.5, 20), mat);
    b.position.y = 0.39; group.add(b);
    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.04, 8, 20), accentMat);
    collar.position.y = 0.66; collar.rotation.x = Math.PI / 2; group.add(collar);
    const top = new THREE.Mesh(new THREE.SphereGeometry(0.15, 16, 12), mat);
    top.position.y = 0.82; top.scale.y = 1.2; group.add(top);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.05, 12, 8), accentMat);
    tip.position.y = 0.98; group.add(tip);
  } else if (type === 'q') {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.3, 0.6, 20), mat);
    b.position.y = 0.44; group.add(b);
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.2, 0.1, 20), accentMat);
    collar.position.y = 0.78; group.add(collar);
    const crown = new THREE.Mesh(new THREE.SphereGeometry(0.2, 16, 12), mat);
    crown.position.y = 0.92; group.add(crown);
    for (let i = 0; i < 5; i++) {
      const spike = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.14, 8), mat);
      const a = (i / 5) * Math.PI * 2;
      spike.position.set(Math.cos(a) * 0.18, 1.03, Math.sin(a) * 0.18);
      group.add(spike);
    }
  } else if (type === 'k') {
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.3, 0.65, 20), mat);
    b.position.y = 0.47; group.add(b);
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.2, 0.1, 20), accentMat);
    collar.position.y = 0.84; group.add(collar);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.19, 16, 12), mat);
    head.position.y = 0.97; group.add(head);
    const v = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.28, 0.07), accentMat);
    v.position.y = 1.2; group.add(v);
    const h = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.07, 0.07), accentMat);
    h.position.y = 1.22; group.add(h);
  }

  group.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  return group;
}

function renderBoard() {
  if (!S.game || !S.three) return;
  const { piecesGroup } = S.three;
  while (piecesGroup.children.length) {
    const m = piecesGroup.children.pop();
    piecesGroup.remove(m);
    m.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
  }

  const chess = S.game.chess;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = FILES[f] + (8 - r);
      const piece = chess.get(sq);
      if (!piece) continue;
      const mesh = createPieceMesh(piece.type, piece.color);
      mesh.position.set(f - 3.5, 0.07, r - 3.5);
      mesh.userData = { type: 'piece', square: sq, color: piece.color, pieceType: piece.type };
      piecesGroup.add(mesh);
    }
  }
  // Highlights
  highlightSquares();
}

function highlightSquares() {
  if (!S.three) return;
  const { boardGroup } = S.three;
  // Reset all square colors
  for (const sq of boardGroup.children) {
    if (sq.userData?.type !== 'square') continue;
    const f = sq.userData.file, r = sq.userData.rank;
    const isLight = (f + r) % 2 === 0;
    sq.material.color.setHex(isLight ? 0xe8d4b0 : 0x6b4423);
    sq.material.emissive.setHex(0x000000);
  }
  // Highlight selected and legal
  const highlightColor = new THREE.Color(0x4ade80);
  const selectColor = new THREE.Color(0xd4af37);
  for (const sq of boardGroup.children) {
    if (sq.userData?.type !== 'square') continue;
    const file = FILES[sq.userData.file];
    const rank = 8 - sq.userData.rank;
    const name = file + rank;
    if (S.selected === name) {
      sq.material.emissive.copy(selectColor);
      sq.material.emissiveIntensity = 0.5;
    } else if (S.legal.includes(name)) {
      sq.material.emissive.copy(highlightColor);
      sq.material.emissiveIntensity = 0.35;
    }
  }
}

function onSquareClick(file, rank) {
  if (!S.game) return;
  const sq = FILES[file] + (8 - rank);
  const chess = S.game.chess;
  const turn = chess.turn();
  const isMyTurn = S.game.mode === 'online' ? (turn === S.game.color) : true;
  if (!isMyTurn) return;
  if (chess.game_over()) return;

  // If already selected and clicked legal target, move
  if (S.selected && S.legal.includes(sq)) {
    makeMove(S.selected, sq);
    return;
  }

  // Try to select a piece
  const piece = chess.get(sq);
  const myColor = S.game.mode === 'online' ? S.game.color : turn;
  if (piece && piece.color === myColor) {
    S.selected = sq;
    S.legal = chess.moves({ square: sq, verbose: true }).map(m => m.to);
    highlightSquares();
  } else {
    S.selected = null; S.legal = [];
    highlightSquares();
  }
}

function makeMove(from, to) {
  const chess = S.game.chess;
  const piece = chess.get(from);
  const promotion = (piece.type === 'p' && (to[1] === '8' || to[1] === '1')) ? 'q' : undefined;

  if (S.game.mode === 'online') {
    S.socket.emit('move', { gameId: S.game.gameId, from, to, promotion });
    return;
  }

  // Local / AI
  let mv;
  try { mv = chess.move({ from, to, promotion: promotion || 'q' }); }
  catch (e) { return; }
  if (!mv) return;

  S.selected = null; S.legal = [];
  renderBoard();
  updateTurnLabel();
  checkLocalEnd();

  if (S.game.mode === 'ai' && !chess.game_over()) {
    setTimeout(aiMove, 400);
  }
}

/* ==================== UTIL ==================== */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

/* ==================== BOOT ==================== */
(function boot() {
  const savedToken = localStorage.getItem('chess_token');
  const savedUser = localStorage.getItem('chess_user');
  if (savedToken && savedUser) {
    S.token = savedToken;
    try { S.user = JSON.parse(savedUser); } catch(e) {}
    connectSocket();
    refreshDashboard();
    showView('dashboard');
  } else {
    showView('welcome');
  }
})();
</script>
</body>
</html>`;

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(HTML);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('♟  Chess server running → http://localhost:' + PORT));
