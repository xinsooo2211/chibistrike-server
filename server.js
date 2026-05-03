/**
 * ChibiStrike — Game Server
 * Node.js + Socket.IO real-time multiplayer backend
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 2e6
});

const PORT = process.env.PORT || 3000;
const MATCH_DURATION = 180; // seconds
const MAP_WIDTH = 1200;
const MAP_HEIGHT = 700;
const PLAYER_SPEED = 150;
const BULLET_SPEED = 500;
const PLAYER_HP = 100;
const BULLET_DAMAGE = 25;
const RESPAWN_TIME = 3000;

// ─── Data Stores ──────────────────────────────────────────────────────────────

const rooms = new Map();   // roomCode → Room
const players = new Map(); // socketId → Player

// ─── Room Factory ─────────────────────────────────────────────────────────────

function createRoom(code) {
  return {
    code,
    players: new Map(),
    bullets: new Map(),
    state: 'lobby',     // lobby | playing | ended
    timer: MATCH_DURATION,
    timerInterval: null,
    scores: { red: 0, blue: 0 },
    bulletIdCounter: 0,
    lastUpdate: Date.now()
  };
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function getTeam(room) {
  const red = [...room.players.values()].filter(p => p.team === 'red').length;
  const blue = [...room.players.values()].filter(p => p.team === 'blue').length;
  return red <= blue ? 'red' : 'blue';
}

function getSpawnPoint(team) {
  if (team === 'red') {
    return { x: 80 + Math.random() * 100, y: 100 + Math.random() * 500 };
  } else {
    return { x: MAP_WIDTH - 180 + Math.random() * 100, y: 100 + Math.random() * 500 };
  }
}

// ─── Game Loop ────────────────────────────────────────────────────────────────

function startGameLoop(room) {
  let lastTime = Date.now();

  room.gameLoop = setInterval(() => {
    const now = Date.now();
    const dt = (now - lastTime) / 1000;
    lastTime = now;

    // Move bullets
    for (const [id, bullet] of room.bullets) {
      bullet.x += bullet.vx * dt;
      bullet.y += bullet.vy * dt;
      bullet.life -= dt;

      if (bullet.life <= 0 || bullet.x < 0 || bullet.x > MAP_WIDTH || bullet.y < 0 || bullet.y > MAP_HEIGHT) {
        room.bullets.delete(id);
        continue;
      }

      // Check hit
      for (const [pid, player] of room.players) {
        if (pid === bullet.ownerId) continue;
        if (player.team === bullet.ownerTeam) continue;
        if (player.dead) continue;

        const dx = player.x - bullet.x;
        const dy = player.y - bullet.y;
        if (Math.sqrt(dx * dx + dy * dy) < 22) {
          player.hp -= BULLET_DAMAGE;
          room.bullets.delete(id);

          if (player.hp <= 0) {
            player.dead = true;
            player.hp = 0;
            const killer = room.players.get(bullet.ownerId);
            if (killer) {
              killer.kills = (killer.kills || 0) + 1;
              room.scores[killer.team] = (room.scores[killer.team] || 0) + 1;
            }
            player.deaths = (player.deaths || 0) + 1;

            io.to(room.code).emit('player_eliminated', {
              eliminatedId: pid,
              killerId: bullet.ownerId,
              scores: room.scores
            });

            setTimeout(() => {
              if (!room.players.has(pid)) return;
              const spawn = getSpawnPoint(player.team);
              player.x = spawn.x;
              player.y = spawn.y;
              player.hp = PLAYER_HP;
              player.dead = false;
              io.to(room.code).emit('player_respawned', { id: pid, x: player.x, y: player.y });
            }, RESPAWN_TIME);
          } else {
            io.to(room.code).emit('player_hit', { id: pid, hp: player.hp });
          }
          break;
        }
      }
    }

    // Broadcast game state
    const state = {
      players: [...room.players.entries()].map(([id, p]) => ({
        id, x: p.x, y: p.y, hp: p.hp, dead: p.dead, team: p.team,
        angle: p.angle, username: p.username, kills: p.kills, deaths: p.deaths,
        customization: p.customization, photoData: p.photoData
      })),
      bullets: [...room.bullets.entries()].map(([id, b]) => ({
        id, x: b.x, y: b.y, team: b.ownerTeam
      })),
      scores: room.scores,
      timer: room.timer
    };

    io.to(room.code).emit('game_state', state);
  }, 50); // 20 FPS server tick
}

function startMatchTimer(room) {
  room.timerInterval = setInterval(() => {
    room.timer--;
    if (room.timer <= 0) {
      endMatch(room);
    }
  }, 1000);
}

function endMatch(room) {
  clearInterval(room.timerInterval);
  clearInterval(room.gameLoop);
  room.state = 'ended';

  const winner = room.scores.red > room.scores.blue ? 'red' :
    room.scores.blue > room.scores.red ? 'blue' : 'draw';

  const leaderboard = [...room.players.values()]
    .sort((a, b) => (b.kills || 0) - (a.kills || 0))
    .map(p => ({
      username: p.username, team: p.team,
      kills: p.kills || 0, deaths: p.deaths || 0,
      photoData: p.photoData, customization: p.customization
    }));

  io.to(room.code).emit('match_ended', { winner, scores: room.scores, leaderboard });
}

// ─── Socket Handlers ──────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  console.log(`[+] Connected: ${socket.id}`);

  // ── Create Room ──
  socket.on('create_room', ({ username, customization, photoData }) => {
    const code = generateRoomCode();
    const room = createRoom(code);
    rooms.set(code, room);

    const team = 'red';
    const spawn = getSpawnPoint(team);
    const player = {
      id: socket.id, username, team, x: spawn.x, y: spawn.y,
      hp: PLAYER_HP, dead: false, angle: 0,
      kills: 0, deaths: 0, customization: customization || {}, photoData: photoData || null
    };

    room.players.set(socket.id, player);
    players.set(socket.id, { roomCode: code });
    socket.join(code);

    socket.emit('room_created', { code, team, players: [...room.players.values()] });
    console.log(`[Room] Created: ${code} by ${username}`);
  });

  // ── Join Room ──
  socket.on('join_room', ({ code, username, customization, photoData }) => {
    const room = rooms.get(code);
    if (!room) return socket.emit('error', { message: 'Room not found.' });
    if (room.state !== 'lobby') return socket.emit('error', { message: 'Match already started.' });
    if (room.players.size >= 10) return socket.emit('error', { message: 'Room is full.' });

    const team = getTeam(room);
    const spawn = getSpawnPoint(team);
    const player = {
      id: socket.id, username, team, x: spawn.x, y: spawn.y,
      hp: PLAYER_HP, dead: false, angle: 0,
      kills: 0, deaths: 0, customization: customization || {}, photoData: photoData || null
    };

    room.players.set(socket.id, player);
    players.set(socket.id, { roomCode: code });
    socket.join(code);

    socket.emit('room_joined', { code, team, players: [...room.players.values()] });
    socket.to(code).emit('player_joined', player);
    console.log(`[Room] ${username} joined ${code} as ${team}`);
  });

  // ── Start Match ──
  socket.on('start_match', () => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (!room || room.state !== 'lobby') return;
    if (room.players.size < 2) return socket.emit('error', { message: 'Need at least 2 players.' });

    room.state = 'playing';
    io.to(room.code).emit('match_started', {
      players: [...room.players.values()],
      mapWidth: MAP_WIDTH,
      mapHeight: MAP_HEIGHT,
      duration: MATCH_DURATION
    });

    startGameLoop(room);
    startMatchTimer(room);
  });

  // ── Player Move ──
  socket.on('player_move', ({ x, y, angle }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (!room || room.state !== 'playing') return;
    const player = room.players.get(socket.id);
    if (!player || player.dead) return;

    player.x = Math.max(20, Math.min(MAP_WIDTH - 20, x));
    player.y = Math.max(20, Math.min(MAP_HEIGHT - 20, y));
    player.angle = angle;
  });

  // ── Shoot ──
  socket.on('shoot', ({ x, y, angle }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (!room || room.state !== 'playing') return;
    const player = room.players.get(socket.id);
    if (!player || player.dead) return;

    const bulletId = `${socket.id}_${room.bulletIdCounter++}`;
    room.bullets.set(bulletId, {
      x: player.x, y: player.y,
      vx: Math.cos(angle) * BULLET_SPEED,
      vy: Math.sin(angle) * BULLET_SPEED,
      ownerId: socket.id,
      ownerTeam: player.team,
      life: 2.0
    });
  });

  // ── Emote ──
  socket.on('emote', ({ type }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    socket.to(meta.roomCode).emit('player_emote', { id: socket.id, type });
  });

  // ── Chat ──
  socket.on('chat', ({ message }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (!player) return;
    const sanitized = message.substring(0, 80).replace(/</g, '&lt;');
    io.to(meta.roomCode).emit('chat_message', {
      username: player.username, team: player.team, message: sanitized
    });
  });

  // ── Update Customization ──
  socket.on('update_customization', ({ customization, photoData }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (!player) return;
    player.customization = customization;
    if (photoData) player.photoData = photoData;
    socket.to(meta.roomCode).emit('customization_updated', {
      id: socket.id, customization, photoData: photoData || player.photoData
    });
  });

  // ── Disconnect ──
  socket.on('disconnect', () => {
    console.log(`[-] Disconnected: ${socket.id}`);
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomCode);
    if (room) {
      room.players.delete(socket.id);
      io.to(meta.roomCode).emit('player_left', { id: socket.id });
      if (room.players.size === 0) {
        clearInterval(room.timerInterval);
        clearInterval(room.gameLoop);
        rooms.delete(meta.roomCode);
        console.log(`[Room] Deleted empty room: ${meta.roomCode}`);
      }
    }
    players.delete(socket.id);
  });
});

// ─── Health Check ─────────────────────────────────────────────────────────────

app.get('/health', (req, res) => res.json({ ok: true, rooms: rooms.size, players: players.size }));

server.listen(PORT, () => console.log(`ChibiStrike server running on :${PORT}`));
