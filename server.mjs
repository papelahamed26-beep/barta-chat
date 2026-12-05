import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ChatStore } from './lib/store.mjs';
import { acceptWebSocketUpgrade } from './lib/websocket.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 64 * 1024) {
      throw new Error('Payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function serveStatic(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  let target = resolved;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(PUBLIC_DIR, 'index.html');
  }

  const ext = path.extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(target);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=3600',
  });
  res.end(content);
}

/**
 * Creates the HTTP + WebSocket server for the messaging app.
 * @param {{ dataFile?: string, port?: number, host?: string }} [options]
 */
export function createAppServer(options = {}) {
  const dataFile =
    options.dataFile ||
    process.env.DATA_FILE ||
    path.join(__dirname, 'data', 'store.json');
  const port = options.port ?? Number(process.env.PORT || 3000);
  const host = options.host ?? (process.env.HOST || '0.0.0.0');

  const store = new ChatStore(dataFile);
  /** @type {Set<import('./lib/websocket.mjs').WebSocketConnection>} */
  const clients = new Set();

  function getOnlineUsernamesInRoom(roomId) {
    const names = new Set();
    for (const client of clients) {
      if (!client.closed && client.meta.roomId === roomId) {
        names.add(client.meta.user.username);
      }
    }
    return Array.from(names);
  }

  function broadcastToRoom(roomId, payload, excludeClient = null) {
    for (const client of clients) {
      if (client !== excludeClient && !client.closed && client.meta.roomId === roomId) {
        client.sendJson(payload);
      }
    }
  }

  function broadcastAll(payload) {
    for (const client of clients) {
      if (!client.closed) {
        client.sendJson(payload);
      }
    }
  }

  function broadcastPresence(roomId) {
    if (!roomId) return;
    broadcastToRoom(roomId, {
      type: 'presence',
      roomId,
      onlineUsers: getOnlineUsernamesInRoom(roomId),
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, clients: clients.size });
      return;
    }

    if (pathname === '/api/register' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = store.registerUser(body.username, body.password);
        if (!result.ok) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 201, { user: result.user, token: result.token });
      } catch {
        sendJson(res, 400, { error: 'অবৈধ অনুরোধ ডেটা।' });
      }
      return;
    }

    if (pathname === '/api/login' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = store.loginUser(body.username, body.password);
        if (!result.ok) {
          sendJson(res, result.status, { error: result.error });
          return;
        }
        sendJson(res, 200, { user: result.user, token: result.token });
      } catch {
        sendJson(res, 400, { error: 'অবৈধ অনুরোধ ডেটা।' });
      }
      return;
    }

    if (pathname === '/api/logout' && req.method === 'POST') {
      const token = getBearerToken(req);
      store.logoutToken(token);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith('/api/')) {
      const token = getBearerToken(req);
      const user = store.getUserByToken(token);
      if (!user) {
        sendJson(res, 401, { error: 'আগে লগইন করুন।' });
        return;
      }

      if (pathname === '/api/me' && req.method === 'GET') {
        sendJson(res, 200, { user });
        return;
      }

      if (pathname === '/api/rooms' && req.method === 'GET') {
        sendJson(res, 200, { rooms: store.listRoomsForUser(user.key) });
        return;
      }

      if (pathname === '/api/rooms' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const result = store.createRoom(user.key, body.name, body.isPrivate);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          if (!result.room.isPrivate) {
            broadcastAll({ type: 'room_list_updated' });
          }
          sendJson(res, 201, { room: result.room });
        } catch {
          sendJson(res, 400, { error: 'অবৈধ অনুরোধ ডেটা।' });
        }
        return;
      }

      if (pathname === '/api/rooms/join' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const result = store.joinRoomByCode(user.key, body.code);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error });
            return;
          }
          sendJson(res, 200, { room: result.room });
        } catch {
          sendJson(res, 400, { error: 'অবৈধ অনুরোধ ডেটা।' });
        }
        return;
      }

      sendJson(res, 404, { error: 'API রুট পাওয়া যায়নি।' });
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(pathname, res);
      return;
    }

    sendJson(res, 405, { error: 'Method Not Allowed' });
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = url.searchParams.get('token') || '';
    const user = store.getUserByToken(token);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = acceptWebSocketUpgrade(req, socket);
    if (!ws) return;

    ws.meta = { user, roomId: null };
    clients.add(ws);

    ws.sendJson({
      type: 'connected',
      user,
      rooms: store.listRoomsForUser(user.key),
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        ws.sendJson({ type: 'error', error: 'অবৈধ JSON বার্তা।' });
        return;
      }

      if (msg.type === 'join_room') {
        const roomId = String(msg.roomId || 'general');
        if (!store.canAccessRoom(user.key, roomId)) {
          ws.sendJson({ type: 'error', error: 'এই রুমে প্রবেশের অনুমতি নেই।' });
          return;
        }
        const prevRoomId = ws.meta.roomId;
        ws.meta.roomId = roomId;
        if (prevRoomId && prevRoomId !== roomId) {
          broadcastPresence(prevRoomId);
        }

        const room = store.getRoom(roomId);
        ws.sendJson({
          type: 'room_joined',
          room: {
            id: room.id,
            name: room.name,
            code: room.code,
            isPrivate: room.isPrivate,
          },
          messages: store.getMessages(roomId),
          onlineUsers: getOnlineUsernamesInRoom(roomId),
        });
        broadcastPresence(roomId);
        return;
      }

      if (msg.type === 'send_message') {
        const roomId = String(msg.roomId || ws.meta.roomId || '');
        if (!roomId || !store.canAccessRoom(user.key, roomId)) {
          ws.sendJson({ type: 'error', error: 'আগে একটি রুমে যোগ দিন।' });
          return;
        }
        const saved = store.addMessage(roomId, user.username, msg.text);
        if (!saved) {
          ws.sendJson({ type: 'error', error: 'ফাঁকা বা অতিরিক্ত বড় মেসেজ পাঠানো যাবে না।' });
          return;
        }
        broadcastToRoom(roomId, {
          type: 'message',
          roomId,
          message: saved,
        });
        return;
      }

      if (msg.type === 'typing') {
        const roomId = ws.meta.roomId;
        if (!roomId) return;
        broadcastToRoom(
          roomId,
          {
            type: 'typing',
            roomId,
            username: user.username,
            isTyping: Boolean(msg.isTyping),
          },
          ws
        );
      }
    });

    ws.on('close', () => {
      const prevRoomId = ws.meta.roomId;
      clients.delete(ws);
      if (prevRoomId) {
        broadcastPresence(prevRoomId);
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.closed) client.ping();
    }
  }, 30000);
  heartbeat.unref();

  return {
    server,
    store,
    start() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          resolve(server.address());
        });
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const client of clients) {
        client.close(1001, 'Server shutting down');
      }
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const app = createAppServer();
  app.start().then((addr) => {
    const boundPort = typeof addr === 'object' && addr ? addr.port : 3000;
    console.log(`Bangla Net Chat running at http://localhost:${boundPort}`);
  });
}
