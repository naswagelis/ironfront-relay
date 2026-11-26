const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const rooms = new Map();

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Iron Front WS Relay OK');
});

const wss = new WebSocketServer({ server });

function cleanup(ws) {
  const code = ws._roomCode;
  if (!code || !rooms.has(code)) return;
  const peers = rooms.get(code).filter((p) => p !== ws);
  if (peers.length === 0) {
    rooms.delete(code);
  } else {
    rooms.set(code, peers);
    for (const peer of peers) {
      if (peer.readyState === 1) {
        peer.send(JSON.stringify({ t: 'left' }));
      }
    }
  }
  ws._roomCode = null;
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    if (msg && msg.t === 'join' && msg.code) {
      const code = String(msg.code).trim();
      const peers = (rooms.get(code) || []).filter((p) => p.readyState === 1);

      if (peers.length >= 2) {
        ws.send(JSON.stringify({ t: 'full' }));
        return;
      }

      peers.push(ws);
      rooms.set(code, peers);
      ws._roomCode = code;

      if (peers.length === 1) {
        ws.send(JSON.stringify({ t: 'wait' }));
      } else {
        for (const p of peers) {
          p.send(JSON.stringify({ t: 'paired' }));
        }
      }
      return;
    }

    const code = ws._roomCode;
    if (!code || !rooms.has(code)) return;
    const peers = rooms.get(code);
    for (const peer of peers) {
      if (peer !== ws && peer.readyState === 1) {
        peer.send(raw.toString());
      }
    }
  });

  ws.on('close', () => cleanup(ws));
  ws.on('error', () => cleanup(ws));
});

server.listen(PORT, () => {
  console.log('Relay listening on port', PORT);
});
