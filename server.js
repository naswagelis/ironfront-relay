const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_GUESTS = 2;
const MAX_ROOMS = 200;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
});

const wss = new WebSocketServer({
  server,
  maxPayload: 256 * 1024
});

const rooms = new Map();
const lobby = new Set();

const send = (ws, o) => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(o));
};

const clean = (s, n) =>
  String(s || '').replace(/[<>]/g, '').trim().slice(0, n) || 'Игрок';

const newId = () => {
  let id;
  do {
    id = String(100000 + Math.floor(Math.random() * 900000));
  } while (rooms.has(id));
  return id;
};

const names = r => r.joiners.map(j => j.name);

function list() {
  return [...rooms.values()].map(r => ({
    id: r.id,
    name: r.name,
    mode: r.mode,
    host: r.host.name,
    seats: r.joiners.length,
    max: MAX_GUESTS,
    started: r.started
  }));
}

let listTimer = null;
function pushList() {
  if (listTimer) return;
  listTimer = setTimeout(() => {
    listTimer = null;
    if (!lobby.size) return;
    const payload = JSON.stringify({ t: 'rooms', rooms: list() });
    for (const ws of lobby) {
      if (ws.readyState === 1) ws.send(payload);
    }
  }, 50);
}

function leave(ws) {
  const r = ws.room;
  if (!r) return;
  ws.room = null;

  if (ws.role === 'host') {
    for (const j of r.joiners) {
      send(j.ws, { t: 'closed' });
      j.ws.room = null;
      j.ws.role = null;
      lobby.add(j.ws);
    }
    rooms.delete(r.id);
  } else {
    const idx = r.joiners.findIndex(j => j.ws === ws);
    if (idx >= 0) r.joiners.splice(idx, 1);
    send(r.host.ws, {
      t: 'peerLeft',
      idx,
      seats: r.joiners.length,
      names: names(r)
    });
    if (idx === 0 && r.joiners.length) {
      send(r.joiners[0].ws, { t: 'promote', mode: r.mode });
      send(r.host.ws, {
        t: 'peer',
        seats: r.joiners.length,
        names: names(r)
      });
    }
    if (!r.joiners.length) r.started = false;
  }
  ws.role = null;
  pushList();
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.room = null;
  ws.role = null;
  ws.lastGameMsg = 0;

  lobby.add(ws);
  send(ws, { t: 'rooms', rooms: list() });

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('error', () => {});

  ws.on('message', raw => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;

    const r = ws.room;

    if (r) {
      if (m.t === 'g') {
        const now = Date.now();
        if (now - ws.lastGameMsg < 15) return;
        ws.lastGameMsg = now;

        const out = JSON.stringify({ t: 'g', d: m.d });
        if (ws.role === 'host') {
          for (const j of r.joiners) {
            if (j.ws.readyState === 1) j.ws.send(out);
          }
        } else if (r.host.ws && r.host.ws.readyState === 1) {
          r.host.ws.send(out);
        }
      } else if (m.t === 'leave') {
        lobby.add(ws);
        leave(ws);
        send(ws, { t: 'rooms', rooms: list() });
      }
      return;
    }

    if (m.t === 'create') {
      if (rooms.size >= MAX_ROOMS) {
        return send(ws, { t: 'err', msg: 'Сервер занят, попробуйте позже' });
      }
      const id = newId();
      const room = {
        id,
        name: clean(m.name, 24),
        mode: m.mode === 'econ' ? 'econ' : 'tdm',
        host: { ws, name: clean(m.host, 16) },
        joiners: [],
        started: false
      };
      rooms.set(id, room);
      ws.room = room;
      ws.role = 'host';
      lobby.delete(ws);
      send(ws, { t: 'created', id, name: room.name, mode: room.mode });
      pushList();
    } else if (m.t === 'join') {
      const room = rooms.get(String(m.id));
      if (!room) return send(ws, { t: 'err', msg: 'Комната уже закрыта' });
      if (room.joiners.length >= MAX_GUESTS) {
        return send(ws, { t: 'err', msg: 'Мест в комнате нет' });
      }
      const j = { ws, name: clean(m.name, 16) };
      room.joiners.push(j);
      room.started = true;
      ws.room = room;
      ws.role = 'joiner';
      lobby.delete(ws);

      send(ws, {
        t: 'joined',
        id: room.id,
        room: room.name,
        mode: room.mode,
        host: room.host.name,
        slot: room.joiners.length
      });
      send(room.host.ws, {
        t: 'peer',
        seats: room.joiners.length,
        names: names(room)
      });
      pushList();
    } else if (m.t === 'rooms') {
      send(ws, { t: 'rooms', rooms: list() });
    }
  });

  ws.on('close', () => {
    lobby.delete(ws);
    leave(ws);
  });
});

const interval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 25000);

wss.on('close', () => clearInterval(interval));

server.listen(PORT, '0.0.0.0', () => {
  console.log('Iron Front relay on port ' + PORT);
});
