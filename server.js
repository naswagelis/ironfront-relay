// Сервер кооператива «Сага о Торвине».
// Запуск: node server.js  (нужен Node.js 18+, внешние пакеты не нужны)
// Транспорт: HTTP + Server-Sent Events (сервер -> клиент) и POST (клиент -> сервер).
// Сервер авторитетен по боссам: урон и здоровье богов считаются здесь.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 2;
const ROOM_IDLE_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 15000;

// Здоровье богов (синхронизировано с BOSS_STATS_BASE клиента)
const BOSS_HP = {
  war: 1150, shadow: 1350, fire: 1550, ice: 1750, thunder: 1950, fallen: 2500,
  zeus: 2600, hercules: 2300, achilles: 2200, helios: 2100, thor: 2150,
  odin: 2450, loki: 2000
};

const rooms = new Map();

const makeId = (n = 6) => crypto.randomBytes(n).toString('base64url').slice(0, n);
// Код комнаты: 5 заглавных букв и цифр без похожих символов (удобно вводить)
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const makeRoomCode = () => {
  let c = '';
  const b = crypto.randomBytes(5);
  for (let i = 0; i < 5; i++) c += ROOM_ALPHABET[b[i] % ROOM_ALPHABET.length];
  return c;
};

function newRoom() {
  return {
    id: makeRoomCode(),
    players: new Map(),      // playerId -> {id,name,token,state,res,lastSeen,slot}
    bosses: {},              // godType -> {hp,maxHp,defeated,fightersHit}
    activeBoss: null,        // godType текущего боя
    createdAt: Date.now(),
    lastActivity: Date.now(),
    seq: 0
  };
}

function broadcast(room, type, data, exceptId = null) {
  room.seq++;
  const payload = `id: ${room.seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const p of room.players.values()) {
    if (p.id === exceptId || !p.res) continue;
    try { p.res.write(payload); } catch (_) {}
  }
  room.lastActivity = Date.now();
}

function publicPlayers(room) {
  return [...room.players.values()].map(p => ({ id: p.id, name: p.name, slot: p.slot, state: p.state || null }));
}

function getRoom(id) { return rooms.get(id); }

function auth(room, body) {
  const p = room && room.players.get(body.player);
  if (!p || p.token !== body.token) return null;
  p.lastSeen = Date.now();
  return p;
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > limit) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

function leave(room, playerId) {
  const p = room.players.get(playerId);
  if (!p) return;
  if (p.res) { try { p.res.end(); } catch (_) {} }
  room.players.delete(playerId);
  broadcast(room, 'playerLeft', { id: playerId });
  if (room.players.size === 0) rooms.delete(room.id);
}

function joinRoom(room, name) {
  if (room.players.size >= MAX_PLAYERS) return null;
  const used = new Set([...room.players.values()].map(p => p.slot));
  const slot = used.has(1) ? 2 : 1;
  const p = {
    id: makeId(8), name: String(name || 'Торвин').slice(0, 16), token: makeId(16),
    state: null, res: null, lastSeen: Date.now(), slot
  };
  room.players.set(p.id, p);
  broadcast(room, 'playerJoined', { id: p.id, name: p.name, slot: p.slot });
  return p;
}

const routes = {
  'POST /api/create': async (req, res, body) => {
    const room = newRoom();
    rooms.set(room.id, room);
    const p = joinRoom(room, body.name);
    send(res, 200, { room: room.id, player: p.id, token: p.token, slot: p.slot });
  },
  'POST /api/join': async (req, res, body) => {
    const room = getRoom(String(body.room || '').toUpperCase());
    if (!room) return send(res, 404, { error: 'Комната не найдена' });
    const p = joinRoom(room, body.name);
    if (!p) return send(res, 409, { error: 'Комната заполнена' });
    send(res, 200, { room: room.id, player: p.id, token: p.token, slot: p.slot });
  },
  'GET /api/events': (req, res, body, url) => {
    const room = getRoom(url.searchParams.get('room'));
    const p = room && room.players.get(url.searchParams.get('player'));
    if (!p || p.token !== url.searchParams.get('token')) return send(res, 403, { error: 'Нет доступа' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    if (p.res) { try { p.res.end(); } catch (_) {} }
    p.res = res;
    p.lastSeen = Date.now();
    const snap = {
      you: p.id, slot: p.slot, players: publicPlayers(room),
      bosses: room.bosses, activeBoss: room.activeBoss
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
    req.on('close', () => { if (p.res === res) p.res = null; });
  },
  'POST /api/state': async (req, res, body) => {
    const room = getRoom(body.room);
    const p = auth(room, body);
    if (!p) return send(res, 403, { error: 'Нет доступа' });
    p.state = {
      x: +body.x || 0, y: +body.y || 0, z: +body.z || 0, face: +body.face || 0,
      hp: +body.hp || 0, anim: String(body.anim || '').slice(0, 24), t: Date.now()
    };
    broadcast(room, 'state', { id: p.id, state: p.state }, p.id);
    send(res, 200, { ok: true });
  },
  // Событие боя: бог начал атаку, игрок прыгнул и т.п. (чисто визуальное, отправляем остальным)
  'POST /api/event': async (req, res, body) => {
    const room = getRoom(body.room);
    const p = auth(room, body);
    if (!p) return send(res, 403, { error: 'Нет доступа' });
    broadcast(room, 'event', { from: p.id, kind: String(body.kind || '').slice(0, 24), data: body.data || null }, p.id);
    send(res, 200, { ok: true });
  },
  // Начало боя с богом: оба игроков должны увидеть одно и то же здоровье
  'POST /api/boss/start': async (req, res, body) => {
    const room = getRoom(body.room);
    const p = auth(room, body);
    if (!p) return send(res, 403, { error: 'Нет доступа' });
    const god = String(body.god || '');
    if (!(god in BOSS_HP)) return send(res, 400, { error: 'Неизвестный бог' });
    if (room.bosses[god] && room.bosses[god].defeated) return send(res, 409, { error: 'Бог уже повержен' });
    if (!room.bosses[god]) room.bosses[god] = { hp: BOSS_HP[god], maxHp: BOSS_HP[god], defeated: false, by: [] };
    room.activeBoss = god;
    broadcast(room, 'bossStart', { god, hp: room.bosses[god].hp, maxHp: room.bosses[god].maxHp, by: p.id });
    send(res, 200, { ok: true });
  },
  // Урон по богу. Сервер сам считает здоровье, клиенты не могут его подделать больше чем на MAX_HIT
  'POST /api/boss/hit': async (req, res, body) => {
    const room = getRoom(body.room);
    const p = auth(room, body);
    if (!p) return send(res, 403, { error: 'Нет доступа' });
    const god = String(body.god || '');
    const b = room.bosses[god];
    if (!b || b.defeated) return send(res, 409, { error: 'Бой не идёт' });
    const dmg = Math.max(0, Math.min(400, Math.round(+body.dmg || 0)));
    b.hp = Math.max(0, b.hp - dmg);
    if (!b.by.includes(p.id)) b.by.push(p.id);
    broadcast(room, 'bossHp', { god, hp: b.hp, maxHp: b.maxHp, from: p.id, dmg });
    if (b.hp <= 0) {
      b.defeated = true;
      room.activeBoss = null;
      broadcast(room, 'bossDown', { god, by: b.by });
    }
    send(res, 200, { hp: b.hp, defeated: b.defeated });
  },
  // Гибель игрока: второй игрок может его поднять (событие)
  'POST /api/down': async (req, res, body) => {
    const room = getRoom(body.room);
    const p = auth(room, body);
    if (!p) return send(res, 403, { error: 'Нет доступа' });
    broadcast(room, 'playerDown', { id: p.id });
    send(res, 200, { ok: true });
  },
  'POST /api/leave': async (req, res, body) => {
    const room = getRoom(body.room);
    const p = auth(room, body);
    if (!p) return send(res, 403, { error: 'Нет доступа' });
    leave(room, p.id);
    send(res, 200, { ok: true });
  }
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const key = `${req.method} ${url.pathname}`;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  if (routes[key]) {
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      return await routes[key](req, res, body, url);
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: 'Некорректный запрос' });
      return;
    }
  }

  // Проверка работоспособности платформой: всегда 200
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
    return send(res, 200, { ok: true, rooms: rooms.size });
  }

  // Раздача игры: положите сюда файл игры рядом с server.js как game.html
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/game.html')) {
    const f = path.join(__dirname, 'game.html');
    if (fs.existsSync(f)) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      return fs.createReadStream(f).pipe(res);
    }
    return send(res, 200, { ok: true, message: 'Сервер работает. Положите game.html рядом с server.js, чтобы открыть игру' });
  }

  send(res, 404, { error: 'Не найдено' });
});

// Очистка: отключаем «зависших» игроков и пустые комнаты
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const p of [...room.players.values()]) {
      if (p.res) { try { p.res.write(': ping\n\n'); } catch (_) {} }
      if (!p.res && now - p.lastSeen > HEARTBEAT_MS * 3) leave(room, p.id);
    }
    if (room.players.size === 0 || now - room.lastActivity > ROOM_IDLE_MS) rooms.delete(room.id);
  }
}, HEARTBEAT_MS);

// Слушаем порт всегда (не важно, как запущен файл), на всех интерфейсах
server.listen(Number(PORT), '0.0.0.0', () => console.log(`Сервер кооператива запущен на порту ${PORT}`));

process.on('uncaughtException', e => console.error('Ошибка:', e));

module.exports = { server, rooms, BOSS_HP };
      
