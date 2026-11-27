// server.js — лобби и ретранслятор для Iron Front
// Установка: npm init -y && npm i ws
// Запуск:    node server.js        (порт: переменная PORT, по умолчанию 8080)
// В игре укажите адрес wss://ваш-домен. Нужен TLS (wss), иначе страница на https не подключится.
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_GUESTS = 2;     // создатель + 2 гостя = места 0/2
const MAX_ROOMS = 200;

const wss = new WebSocketServer({ port: PORT });
const rooms = new Map();  // id -> { id, name, mode, host:{ws,name}, joiners:[{ws,name}], started }
const lobby = new Set();  // сокеты, которые смотрят список комнат

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)) };
const clean = (s, n) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n) || 'Игрок';
const newId = () => { let id; do { id = String(100000 + Math.floor(Math.random() * 900000)) } while (rooms.has(id)); return id };
const names = r => r.joiners.map(j => j.name);

function list() {
  return [...rooms.values()].map(r => ({
    id: r.id, name: r.name, mode: r.mode, host: r.host.name,
    seats: r.joiners.length, max: MAX_GUESTS, started: r.started
  }));
}
function pushList() {
  const m = { t: 'rooms', rooms: list() };
  for (const ws of lobby) send(ws, m);
}

function leave(ws) {
  const r = ws.room;
  if (!r) return;
  ws.room = null;
  if (ws.role === 'host') {
    for (const j of r.joiners) { send(j.ws, { t: 'closed' }); j.ws.room = null }
    rooms.delete(r.id);
  } else {
    const idx = r.joiners.findIndex(j => j.ws === ws);
    if (idx >= 0) r.joiners.splice(idx, 1);
    send(r.host.ws, { t: 'peerLeft', idx, seats: r.joiners.length, names: names(r) });
    if (idx === 0 && r.joiners.length) {
      // первый гость вышел: второй гость становится игроком боя
      send(r.joiners[0].ws, { t: 'promote', mode: r.mode });
      send(r.host.ws, { t: 'peer', seats: r.joiners.length, names: names(r) });
    }
    if (!r.joiners.length) r.started = false;
  }
  pushList();
}

wss.on('connection', ws => {
  ws.room = null;
  ws.role = null;
  lobby.add(ws);
  send(ws, { t: 'rooms', rooms: list() });

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw) } catch (e) { return }
    const r = ws.room;

    // внутри комнаты: игровой трафик пересылаем без изменений
    if (r) {
      if (m.t === 'g') {
        if (ws.role === 'host') { for (const j of r.joiners) send(j.ws, { t: 'g', d: m.d }) }
        else send(r.host.ws, { t: 'g', d: m.d });
      } else if (m.t === 'leave') {
        leave(ws);
      }
      return;
    }

    if (m.t === 'create') {
      if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'err', msg: 'Сервер занят, попробуйте позже' });
      const id = newId();
      const room = {
        id, name: clean(m.name, 24), mode: m.mode === 'econ' ? 'econ' : 'tdm',
        host: { ws, name: clean(m.host, 16) }, joiners: [], started: false
      };
      rooms.set(id, room);
      ws.room = room; ws.role = 'host'; lobby.delete(ws);
      send(ws, { t: 'created', id, name: room.name, mode: room.mode });
      pushList();
    } else if (m.t === 'join') {
      const room = rooms.get(String(m.id));
      if (!room) return send(ws, { t: 'err', msg: 'Комната уже закрыта' });
      if (room.joiners.length >= MAX_GUESTS) return send(ws, { t: 'err', msg: 'Мест в комнате нет' });
      const j = { ws, name: clean(m.name, 16) };
      room.joiners.push(j);
      room.started = true;
      ws.room = room; ws.role = 'joiner'; lobby.delete(ws);
      send(ws, { t: 'joined', id: room.id, room: room.name, mode: room.mode, host: room.host.name, slot: room.joiners.length });
      send(room.host.ws, { t: 'peer', seats: room.joiners.length, names: names(room) });
      pushList();
    }
  });

  ws.on('close', () => { lobby.delete(ws); leave(ws) });
});

// пинг, чтобы хостинг не рвал простаивающие соединения
setInterval(() => wss.clients.forEach(ws => { try { ws.ping() } catch (e) {} }), 25000);
console.log('Iron Front lobby server on port ' + PORT);
                                  
