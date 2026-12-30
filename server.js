'use strict';
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

// CORS open + allowed to run inside an iframe
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Security-Policy', 'frame-ancestors *');
  next();
});
app.use('/vendor', express.static(path.dirname(require.resolve('three'))));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/health', (req, res) => res.send('ok'));

/* ---------------- constants ---------------- */
const MAX_PLAYERS = 10;
const HALF = 24;               // every world is the same size
const RADIUS = 0.4;
const GRAVITY = 24;
const JUMP_V = 9;
const BOT_SPEED = 7.6;
const HOLDER_BOOST = 1.1;      // bomb holder is a little faster
const TOUCH_DIST = 0.95;
const NO_BACK_MS = 2000;
const MIN_HOLD_MS = 500;       // touch passes only: stops instant chain passes in a crowd
const FUSE_MIN = 20000, FUSE_MAX = 40000;
const ZONE_WAIT = 10;          // seconds before the map starts shrinking
const ZONE_END = 7;            // radius of the final circle
const ZONE_OUT_LIMIT = 3000;   // ms outside the border before you are out
const ZONE_SLACK = 0.35;       // forgiveness for network delay
const COUNTDOWN_MS = 4000, BOOM_MS = 2500, WINNER_MS = 7000;
const COLORS = ['#e53935', '#1e88e5', '#43a047', '#fdd835', '#8e24aa', '#fb8c00', '#00acc1', '#ec407a', '#f5f5f5', '#6d4c41'];
const BOT_NAMES = ['Sparky', 'Boomer', 'Fizz', 'Dynamo', 'Pepper', 'Rocket', 'Ziggy', 'Blaze', 'Pop', 'Nitro', 'Flash'];
const SKINS = ['classic', 'stripes', 'suspenders', 'hero', 'ninja', 'astro'];
const HATS = ['none', 'cap', 'beanie', 'party', 'cowboy', 'tophat', 'crown'];
const BOMBS = ['classic', 'watermelon', 'pumpkin', 'disco', 'skull', 'gold'];

/* ---------------- worlds ----------------
   Each layout describes ONE quarter of the arena and is rotated 4 times,
   so every side is equally good. Every world has the same pieces:
   1 platform, 2 low blocks, 2 tall obstacles. Only the positions differ.
   p = platform [x, z, rotated?], b = low block, t = tall obstacle        */
const WORLDS = {
  desert:  { name: 'Desert',       p: [11, 11, 0], b: [[4, 5], [18, 4]],   t: [[5, 17], [18, 18]] },
  snow:    { name: 'Snow',         p: [5, 14, 0],  b: [[13, 4], [17, 15]], t: [[5, 5], [19, 8]] },
  jungle:  { name: 'Jungle',       p: [15, 6, 1],  b: [[5, 9], [12, 18]],  t: [[8, 3], [19, 16]] },
  rooftop: { name: 'City Rooftop', p: [8, 7, 0],   b: [[18, 10], [6, 19]], t: [[17, 3], [14, 15]] },
  candy:   { name: 'Candy',        p: [16, 16, 1], b: [[8, 4], [4, 13]],   t: [[11, 10], [19, 5]] },
  beach:   { name: 'Beach',        p: [6, 18, 0],  b: [[11, 6], [19, 13]], t: [[4, 9], [15, 19]] },
  space:   { name: 'Space',        p: [17, 7, 0],  b: [[5, 4], [10, 15]],  t: [[9, 9], [18, 19]] },
  factory: { name: 'Factory',      p: [7, 11, 1],  b: [[14, 4], [15, 17]], t: [[4, 19], [18, 11]] }
};

function buildObstacles(key) {
  const L = WORLDS[key];
  const quarter = [];
  quarter.push({ k: 'p', x: L.p[0], z: L.p[1], w: L.p[2] ? 3 : 5, d: L.p[2] ? 5 : 3, h: 1.5 });
  for (const [x, z] of L.b) quarter.push({ k: 'b', x, z, w: 2, d: 2, h: 1 });
  for (const [x, z] of L.t) quarter.push({ k: 't', x, z, w: 1.4, d: 1.4, h: 4 });
  const out = [];
  for (let r = 0; r < 4; r++) {
    for (const o of quarter) {
      let { x, z, w, d } = o;
      for (let i = 0; i < r; i++) { [x, z] = [-z, x]; [w, d] = [d, w]; }
      out.push({ k: o.k, x, z, w, d, h: o.h });
    }
  }
  return out;
}

/* ---------------- shrinking zone ---------------- */
/* the safe area is a square with rounded corners: s = half size, k = roundness (1 = circle) */
function zoneDist(z, x, y) {                    // negative inside, positive outside
  const c = z.s * z.k, qx = Math.abs(x) - (z.s - c), qy = Math.abs(y) - (z.s - c);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - c;
}
function zonePush(z, p, amount) {               // direction that leads back inside, times amount
  const e = 0.05;
  const nx = zoneDist(z, p.x + e, p.z) - zoneDist(z, p.x - e, p.z), nz = zoneDist(z, p.x, p.z + e) - zoneDist(z, p.x, p.z - e);
  const len = Math.hypot(nx, nz) || 1;
  return [-nx / len * amount, -nz / len * amount];
}
function zoneAt(seconds, duration) {
  const u = Math.max(0, Math.min(1, (seconds - ZONE_WAIT) / duration));
  const progress = 0.55 * u + 0.45 * u * u;     // slow at first, then a little faster
  return { s: HALF - (HALF - ZONE_END) * progress, k: progress, p: progress, t: seconds, d: duration };
}
const fullZone = () => zoneAt(0, 60);

/* ---------------- physics (same rules as the client) ---------------- */
function hits(o, x, z) {
  return Math.abs(x - o.x) < o.w / 2 + RADIUS && Math.abs(z - o.z) < o.d / 2 + RADIUS;
}
function blockedAt(obs, x, z, y) {
  if (Math.abs(x) > HALF - RADIUS || Math.abs(z) > HALF - RADIUS) return 99;
  let h = 0;
  for (const o of obs) if (y < o.h - 0.05 && hits(o, x, z)) h = Math.max(h, o.h);
  return h;
}
function physics(obs, p, vx, vz, dt) {
  if (!blockedAt(obs, p.x + vx * dt, p.z, p.y)) p.x += vx * dt;
  if (!blockedAt(obs, p.x, p.z + vz * dt, p.y)) p.z += vz * dt;
  let floor = 0;
  for (const o of obs) if (p.y >= o.h - 0.05 && hits(o, p.x, p.z)) floor = Math.max(floor, o.h);
  p.vy -= GRAVITY * dt;
  p.y += p.vy * dt;
  if (p.y <= floor) { p.y = floor; p.vy = 0; p.ground = true; } else p.ground = false;
}

/* ---------------- rooms ---------------- */
const rooms = new Map();
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const rand = (a, b) => a + Math.random() * (b - a);
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
const num = (v, lo, hi) => Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : 0;

function cleanLook(l) {
  l = l || {};
  return {
    skin: SKINS.includes(l.skin) ? l.skin : 'classic',
    hat: HATS.includes(l.hat) ? l.hat : 'none',
    bomb: BOMBS.includes(l.bomb) ? l.bomb : 'classic'
  };
}
function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({ length: 4 }, () => pick(abc)).join(''); } while (rooms.has(c));
  return c;
}
function newRoom(bots) {
  const room = { code: newCode(), bots, host: null, players: new Map(), state: 'lobby', world: null, obstacles: [], round: 0, holder: null, noBack: null, gotAt: 0, fuseEnd: 0, phaseEnd: 0, sendAcc: 0, zone: fullZone(), zoneStart: 0, zoneWarned: false, active: [] };
  rooms.set(room.code, room);
  return room;
}
function addPlayer(room, id, name, look, bot) {
  const used = new Set([...room.players.values()].map(p => p.color));
  const p = {
    id, bot, look, name: name || 'Player', color: COLORS.find(c => !used.has(c)) || COLORS[0],
    x: 0, y: 0, z: 0, vy: 0, ry: 0, moving: 0, alive: false, ground: true, lastMove: Date.now(), lastChat: 0,
    think: 0, dir: 0, speedNow: 0, outSince: 0
  };
  room.players.set(id, p);
  if (!room.host && !bot) room.host = id;
  return p;
}
const publicPlayers = room => [...room.players.values()].map(p => ({ id: p.id, name: p.name, color: p.color, look: p.look, bot: p.bot, alive: p.alive }));
function sendLobby(room) {
  io.to(room.code).emit('lobby', { code: room.code, host: room.host, state: room.state, bots: room.bots, players: publicPlayers(room) });
}
const alive = room => [...room.players.values()].filter(p => p.alive);

function spawnPoints(obs, n) {
  const pts = [];
  for (let tries = 0; pts.length < n && tries < 4000; tries++) {
    const x = rand(-HALF + 2, HALF - 2), z = rand(-HALF + 2, HALF - 2);
    const free = obs.every(o => Math.abs(x - o.x) > o.w / 2 + 1 || Math.abs(z - o.z) > o.d / 2 + 1);
    const minGap = tries < 2000 ? 7 : 3;
    if (free && pts.every(q => Math.hypot(q.x - x, q.z - z) > minGap)) pts.push({ x, z });
  }
  while (pts.length < n) pts.push({ x: pts.length - 5, z: 0 });
  return pts;
}

function roundPayload(room) {
  return {
    r: room.round, world: room.world, name: WORLDS[room.world].name, half: HALF, obstacles: room.obstacles,
    countdown: Math.max(0, room.phaseEnd - Date.now()),
    spawns: Object.fromEntries([...room.players.values()].map(p => [p.id, { x: p.x, y: p.y, z: p.z, ry: p.ry }]))
  };
}

function startRound(room) {
  room.world = pick(Object.keys(WORLDS).filter(k => k !== room.world)); // never the same world twice in a row
  room.obstacles = buildObstacles(room.world);
  room.round++;
  room.state = 'countdown';
  room.phaseEnd = Date.now() + COUNTDOWN_MS;
  room.holder = null;
  room.noBack = null;
  room.zone = fullZone();
  room.zoneStart = 0;
  room.zoneWarned = false;
  room.active = room.obstacles;
  const pts = spawnPoints(room.obstacles, room.players.size);
  let i = 0;
  for (const p of room.players.values()) {
    const s = pts[i++];
    Object.assign(p, { x: s.x, y: 0, z: s.z, vy: 0, ry: Math.atan2(s.x, s.z), alive: true, moving: 0, think: 0, outSince: 0, lastMove: Date.now() });
  }
  sendLobby(room);
  io.to(room.code).emit('round', roundPayload(room));
}

function giveBomb(room, toId, fromId) {
  const now = Date.now();
  room.holder = toId;
  room.gotAt = now;
  room.noBack = fromId ? { id: fromId, until: now + NO_BACK_MS } : null;
  const to = room.players.get(toId);
  if (to) to.think = to.bot ? 0.5 : 0; // bots need a moment to react
  io.to(room.code).emit('bomb', { holder: toId, from: fromId || null });
}
function newFuse(room) {
  const list = alive(room);
  if (list.length < 2) return endRound(room);
  room.state = 'play';
  if (!room.zoneStart) { room.zoneStart = Date.now(); room.zoneDuration = 60 + 12 * list.length; }
  room.fuseEnd = Date.now() + rand(FUSE_MIN, FUSE_MAX);
  giveBomb(room, pick(list).id, null);
}
function canReceive(room, p) {
  return p.alive && p.id !== room.holder && !(room.noBack && room.noBack.id === p.id && Date.now() < room.noBack.until);
}
function tryPass(room, fromId, toId) {
  if (room.state !== 'play' || room.holder !== fromId) return false;
  const a = room.players.get(fromId), b = room.players.get(toId);
  if (!a || !b || !a.alive || !canReceive(room, b)) return false;
  giveBomb(room, toId, fromId);
  return true;
}

function explode(room) {
  const p = room.players.get(room.holder);
  room.holder = null;
  room.noBack = null;
  if (p) {
    p.alive = false;
    io.to(room.code).emit('boom', { id: p.id, name: p.name, x: p.x, y: p.y, z: p.z });
  }
  sendLobby(room);
  if (alive(room).length < 2) return endRound(room);
  room.state = 'boom';
  room.phaseEnd = Date.now() + BOOM_MS;
}
function zoneOut(room, p) {
  p.alive = false;
  p.outSince = 0;
  io.to(room.code).emit('out', { id: p.id, name: p.name, x: p.x, y: p.y, z: p.z });
  const hadBomb = room.holder === p.id;
  if (hadBomb) { room.holder = null; room.noBack = null; }
  sendLobby(room);
  if (alive(room).length < 2) return endRound(room);
  if (hadBomb) { room.state = 'boom'; room.phaseEnd = Date.now() + BOOM_MS; }
}
function updateZone(room, now) {
  if (!room.zoneStart) return;
  room.zone = zoneAt((now - room.zoneStart) / 1000, room.zoneDuration);
  // obstacles the border has passed have fallen and no longer block anyone
  room.active = room.obstacles.filter(o => zoneDist(room.zone, o.x, o.z) <= 0);
  if (!room.zoneWarned && room.zone.t >= ZONE_WAIT - 3) { room.zoneWarned = true; io.to(room.code).emit('zonewarn'); }
  for (const p of room.players.values()) {
    if (room.state !== 'play' && room.state !== 'boom') break;
    if (!p.alive || p.bot) continue;
    if (zoneDist(room.zone, p.x, p.z) <= ZONE_SLACK) p.outSince = 0;
    else if (!p.outSince) p.outSince = now;
    else if (now - p.outSince > ZONE_OUT_LIMIT) zoneOut(room, p);
  }
}
function endRound(room) {
  const w = alive(room)[0];
  room.state = 'winner';
  room.holder = null;
  room.phaseEnd = Date.now() + WINNER_MS;
  io.to(room.code).emit('winner', { id: w ? w.id : null, name: w ? w.name : 'Nobody', color: w ? w.color : '#fff', next: WINNER_MS });
}
function toLobby(room, message) {
  room.state = 'lobby';
  room.holder = null;
  for (const p of room.players.values()) p.alive = false;
  io.to(room.code).emit('tolobby', { message });
  sendLobby(room);
}

function leave(socket) {
  const room = rooms.get(socket.data.room);
  socket.data.room = null;
  if (!room) return;
  socket.leave(room.code);
  const wasHolder = room.holder === socket.id;
  room.players.delete(socket.id);
  const humans = [...room.players.values()].filter(p => !p.bot);
  if (!humans.length) { rooms.delete(room.code); return; }
  if (room.host === socket.id) room.host = humans[0].id;
  if (!room.bots && room.players.size < 2 && room.state !== 'lobby') return toLobby(room, 'Not enough players. Waiting for friends.');
  if ((room.state === 'play' || room.state === 'countdown' || room.state === 'boom') && alive(room).length < 2) endRound(room);
  else if (wasHolder && room.state === 'play') giveBomb(room, pick(alive(room)).id, null);
  sendLobby(room);
}

/* ---------------- bots ---------------- */
function moveBot(room, b, dt) {
  const holder = room.players.get(room.holder);
  const isHolder = holder === b;
  let target = null, threat = null;
  if (isHolder) {
    let best = Infinity;
    for (const p of room.players.values()) {
      if (!canReceive(room, p)) continue;
      const d = Math.hypot(p.x - b.x, p.z - b.z) + Math.abs(p.y - b.y);
      if (d < best) { best = d; target = p; }
    }
  } else if (holder) threat = holder;

  b.think -= dt;
  if (b.think <= 0) {
    b.think = 0.12 + Math.random() * 0.12;
    let bestScore = -Infinity, bestDir = b.dir, speed = BOT_SPEED;
    const threatDist = threat ? Math.hypot(threat.x - b.x, threat.z - b.z) : 99;
    const zone = room.zone, margin = Math.min(3.5, zone.s * 0.35);
    const nearEdge = zoneDist(zone, b.x, b.z) > -margin;
    for (let i = 0; i < 16; i++) {
      const a = i / 16 * Math.PI * 2, sx = Math.sin(a), sz = Math.cos(a);
      const ex = b.x + sx * 3, ez = b.z + sz * 3;
      const near = blockedAt(room.active, b.x + sx * 1.1, b.z + sz * 1.1, b.y);
      const far = blockedAt(room.active, ex, ez, b.y);
      let score = Math.random() * 0.8 + Math.cos(a - b.dir) * 0.6;
      if (near > 1.6) score -= 30; else if (near > 0) score -= 0.8;
      if (far > 1.6) score -= 4;
      // the red wall matters more than anything else
      score -= Math.max(0, zoneDist(zone, ex, ez) + margin) * 9;
      if (nearEdge) score -= Math.hypot(ex, ez) * 4;
      if (target) score -= Math.hypot(target.x - ex, target.z - ez) * 3;
      else if (threat && threatDist < 16) {
        score += Math.hypot(threat.x - ex, threat.z - ez) * 2;
        score -= Math.max(0, zoneDist(zone, ex, ez) + 6) * 1.5;   // avoid being cornered
        if (far === 1.5 && threatDist < 9) score += 2.5;     // jump up on platforms
      }
      if (score > bestScore) { bestScore = score; bestDir = a; }
    }
    b.dir = bestDir;
    if (!target && !(threat && threatDist < 16)) speed = isHolder ? 0 : BOT_SPEED * 0.4;
    b.speedNow = speed * (isHolder ? HOLDER_BOOST : 1);
    if (b.ground && target && target.y > b.y + 0.6 && Math.hypot(target.x - b.x, target.z - b.z) < 4) b.vy = JUMP_V;
  }
  const sx = Math.sin(b.dir), sz = Math.cos(b.dir);
  const ahead = blockedAt(room.active, b.x + sx * 0.8, b.z + sz * 0.8, b.y);
  if (b.ground && ahead > 0 && ahead < b.y + 1.65) b.vy = JUMP_V;
  physics(room.active, b, sx * b.speedNow, sz * b.speedNow, dt);
  // safety net: a bot is never left outside the border
  const out = zoneDist(room.zone, b.x, b.z);
  if (out > -0.2) { const [px, pz] = zonePush(room.zone, b, out + 0.2); b.x += px; b.z += pz; }
  b.ry = b.dir + Math.PI;
  b.moving = b.speedNow > 0 ? 1 : 0;
}

/* ---------------- main loop ---------------- */
let last = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  for (const room of rooms.values()) {
    if (room.state === 'lobby') continue;
    if (room.state === 'countdown' && now >= room.phaseEnd) newFuse(room);
    else if (room.state === 'boom' && now >= room.phaseEnd) newFuse(room);
    else if (room.state === 'winner' && now >= room.phaseEnd) {
      if (room.players.size >= 2) startRound(room); else toLobby(room, 'Waiting for at least 2 players.');
    }
    if (room.state === 'play' || room.state === 'boom') updateZone(room, now);
    if (room.state === 'play' || room.state === 'boom' || room.state === 'winner') {
      for (const p of room.players.values()) if (p.bot && p.alive && room.state !== 'winner') moveBot(room, p, dt);
    }
    if (room.state === 'play') {
      if (now >= room.fuseEnd) explode(room);
      else {
        const h = room.players.get(room.holder);
        if (h) {
          let best = null, bd = TOUCH_DIST;
          for (const p of room.players.values()) {
            const d = Math.hypot(p.x - h.x, p.z - h.z);
            if (d <= bd && canReceive(room, p) && Math.abs(p.y - h.y) < 1.5) { best = p; bd = d; }
          }
          if (best && now - room.gotAt >= MIN_HOLD_MS) tryPass(room, h.id, best.id);
        }
      }
    }
    room.sendAcc += dt;
    if (room.sendAcc >= 0.045) {
      room.sendAcc = 0;
      const left = (room.fuseEnd - now) / 1000;
      const urgency = room.state === 'play' ? Math.round(Math.max(0, Math.min(1, 1 - left / 12)) * 20) / 20 : 0;
      io.to(room.code).volatile.emit('state', {
        r: room.round, h: room.holder, u: urgency,
        z: [+room.zone.s.toFixed(3), +room.zone.k.toFixed(4), +room.zone.t.toFixed(2), room.zoneDuration || 0],
        p: [...room.players.values()].map(p => [p.id, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.ry.toFixed(2), p.moving, p.alive ? 1 : 0, p.alive && p.outSince ? +Math.max(0, (ZONE_OUT_LIMIT - (now - p.outSince)) / 1000).toFixed(1) : 0])
      });
    }
  }
}, 1000 / 30);

/* ---------------- sockets ---------------- */
io.on('connection', socket => {
  const enter = (room, data) => {
    leave(socket);
    socket.data.room = room.code;
    socket.join(room.code);
    addPlayer(room, socket.id, clean(data.name, 12), cleanLook(data.look), false);
    socket.emit('joined', { code: room.code, you: socket.id, bots: room.bots });
  };
  const myRoom = () => rooms.get(socket.data.room);

  socket.on('create', data => {
    const room = newRoom(false);
    enter(room, data || {});
    sendLobby(room);
  });
  socket.on('join', data => {
    data = data || {};
    const room = rooms.get(clean(data.code, 4).toUpperCase());
    if (!room || room.bots) return socket.emit('err', 'Room not found. Check the code.');
    if (room.players.size >= MAX_PLAYERS) return socket.emit('err', 'Room is full (10 players max).');
    enter(room, data);
    sendLobby(room);
    if (room.state !== 'lobby') socket.emit('round', roundPayload(room)); // watch until next round
  });
  socket.on('bots', data => {
    data = data || {};
    const room = newRoom(true);
    enter(room, data);
    const count = Math.round(num(data.count, 1, MAX_PLAYERS - 1)) || 5;
    const names = [...BOT_NAMES].sort(() => Math.random() - 0.5);
    for (let i = 0; i < count; i++) {
      addPlayer(room, `bot-${room.code}-${i}`, names[i], { skin: pick(SKINS), hat: pick(HATS), bomb: 'classic' }, true);
    }
    startRound(room);
  });
  socket.on('start', () => {
    const room = myRoom();
    if (!room || room.host !== socket.id || room.state !== 'lobby') return;
    if (room.players.size < 2) return socket.emit('err', 'Waiting for at least 2 players.');
    startRound(room);
  });
  socket.on('move', m => {
    const room = myRoom();
    if (!room || !m || m.r !== room.round) return;
    const p = room.players.get(socket.id);
    if (!p || !p.alive) return;
    const now = Date.now();
    const max = Math.min(1, (now - p.lastMove) / 1000) * 14 + 1.5; // no teleporting
    p.lastMove = now;
    const x = num(m.x, -HALF, HALF), z = num(m.z, -HALF, HALF);
    const d = Math.hypot(x - p.x, z - p.z);
    const k = d > max ? max / d : 1;
    p.x += (x - p.x) * k;
    p.z += (z - p.z) * k;
    p.y = num(m.y, 0, 8);
    p.ry = num(m.ry, -10000, 10000);
    p.moving = m.m ? 1 : 0;
  });
  socket.on('pass', id => {
    const room = myRoom();
    // the player aimed the crosshair at this target: any distance, immediately
    if (room) tryPass(room, socket.id, String(id));
  });
  socket.on('chat', text => {
    const room = myRoom();
    const p = room && room.players.get(socket.id);
    const msg = clean(text, 80);
    if (!p || !msg || Date.now() - p.lastChat < 500) return;
    p.lastChat = Date.now();
    io.to(room.code).emit('chat', { name: p.name, color: p.color, msg });
  });
  socket.on('leave', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log('TICKING BOMB running on port ' + PORT));
