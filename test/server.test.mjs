import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createAppServer } from '../server.mjs';

function waitForWsEvent(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket event'));
    }, timeoutMs);

    function onMsg(event) {
      const payload = JSON.parse(event.data);
      if (predicate(payload)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(payload);
      }
    }

    ws.addEventListener('message', onMsg);
  });
}

describe('Bangla Net Chat Server', () => {
  let tmpDir;
  let app;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barta-test-'));
    app = createAppServer({
      dataFile: path.join(tmpDir, 'store.json'),
      port: 0,
      host: '127.0.0.1',
    });
    const addr = await app.start();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers, logs in, and rejects unauthenticated API access', async () => {
    const unauth = await fetch(`${baseUrl}/api/rooms`);
    assert.equal(unauth.status, 401);

    const regRes = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'rahim', password: 'secret' }),
    });
    assert.equal(regRes.status, 201);
    const regData = await regRes.json();
    assert.equal(regData.user.username, 'rahim');
    assert.ok(regData.token);

    const dupRes = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Rahim', password: 'secret' }),
    });
    assert.equal(dupRes.status, 409);

    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'rahim', password: 'secret' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.ok(loginData.token);
  });

  it('creates private room, joins by code, and exchanges real-time WebSocket messages', async () => {
    const u1Res = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'karim', password: 'pass123' }),
    });
    const u1 = await u1Res.json();

    const u2Res = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'salma', password: 'pass123' }),
    });
    const u2 = await u2Res.json();

    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u1.token}`,
      },
      body: JSON.stringify({ name: 'গোপন আড্ডা', isPrivate: true }),
    });
    assert.equal(createRes.status, 201);
    const { room } = await createRes.json();
    assert.equal(room.isPrivate, true);
    assert.ok(room.code);

    // Salma cannot see private room before joining
    const listBefore = await fetch(`${baseUrl}/api/rooms`, {
      headers: { Authorization: `Bearer ${u2.token}` },
    }).then((r) => r.json());
    assert.equal(listBefore.rooms.some((r) => r.id === room.id), false);

    // Salma joins by invite code
    const joinRes = await fetch(`${baseUrl}/api/rooms/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u2.token}`,
      },
      body: JSON.stringify({ code: room.code }),
    });
    assert.equal(joinRes.status, 200);

    const ws1 = new WebSocket(`${wsBaseUrl}/ws?token=${u1.token}`);
    const ws2 = new WebSocket(`${wsBaseUrl}/ws?token=${u2.token}`);

    await Promise.all([
      waitForWsEvent(ws1, (m) => m.type === 'connected'),
      waitForWsEvent(ws2, (m) => m.type === 'connected'),
    ]);

    ws1.send(JSON.stringify({ type: 'join_room', roomId: room.id }));
    ws2.send(JSON.stringify({ type: 'join_room', roomId: room.id }));

    await Promise.all([
      waitForWsEvent(ws1, (m) => m.type === 'room_joined' && m.room.id === room.id),
      waitForWsEvent(ws2, (m) => m.type === 'room_joined' && m.room.id === room.id),
    ]);

    const typingPromise = waitForWsEvent(
      ws2,
      (m) => m.type === 'typing' && m.username === 'karim' && m.isTyping === true
    );
    ws1.send(JSON.stringify({ type: 'typing', isTyping: true }));
    await typingPromise;

    const msgPromise = waitForWsEvent(
      ws2,
      (m) => m.type === 'message' && m.message.text === 'হ্যালো সালমা!'
    );
    ws1.send(JSON.stringify({ type: 'send_message', roomId: room.id, text: 'হ্যালো সালমা!' }));
    const received = await msgPromise;

    assert.equal(received.message.sender, 'karim');
    assert.equal(received.message.roomId, room.id);

    ws1.close();
    ws2.close();
  });

  it('serves PWA shell assets and health endpoint', async () => {
    const [healthRes, htmlRes, manifestRes, swRes] = await Promise.all([
      fetch(`${baseUrl}/api/health`),
      fetch(`${baseUrl}/`),
      fetch(`${baseUrl}/manifest.webmanifest`),
      fetch(`${baseUrl}/sw.js`),
    ]);

    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /বার্তা/);

    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, 'standalone');

    assert.equal(swRes.status, 200);
  });
});
