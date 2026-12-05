const TOKEN_KEY = 'barta_auth_token';
const LAST_ROOM_KEY = 'barta_last_room';

const el = (id) => document.getElementById(id);

const state = {
  authMode: 'login',
  token: localStorage.getItem(TOKEN_KEY) || '',
  user: null,
  rooms: [],
  activeRoomId: localStorage.getItem(LAST_ROOM_KEY) || 'general',
  activeRoomCode: 'GENERAL',
  ws: null,
  reconnectAttempts: 0,
  reconnectTimer: null,
  typingUsers: new Set(),
  typingTimer: null,
  isTypingSent: false,
  deferredInstallPrompt: null,
};

function showToast(message, isError = false) {
  const container = el('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast${isError ? ' error' : ''}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 3200);
}

function formatTime(isoString) {
  try {
    return new Date(isoString).toLocaleTimeString('bn-BD', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

async function apiRequest(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'সার্ভারে সমস্যা হয়েছে।');
  }
  return data;
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isLogin = mode === 'login';
  el('tab-login').classList.toggle('active', isLogin);
  el('tab-register').classList.toggle('active', !isLogin);
  el('tab-login').setAttribute('aria-selected', String(isLogin));
  el('tab-register').setAttribute('aria-selected', String(!isLogin));
  el('auth-submit').textContent = isLogin ? 'লগইন করুন' : 'অ্যাকাউন্ট তৈরি করুন';
  el('auth-password').setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
  el('auth-error').classList.add('hidden');
}

function showAuthScreen() {
  el('app-screen').classList.add('hidden');
  el('auth-screen').classList.remove('hidden');
}

function showAppScreen() {
  el('auth-screen').classList.add('hidden');
  el('app-screen').classList.remove('hidden');
  el('current-username').textContent = state.user.username;
  el('user-avatar').textContent = state.user.username.slice(0, 1).toUpperCase();
}

function setConnectionStatus(online) {
  const pill = el('connection-status');
  pill.classList.toggle('online', online);
  pill.classList.toggle('offline', !online);
  pill.textContent = online ? 'অনলাইন' : 'পুনরায় সংযোগ হচ্ছে...';
}

function openSidebar(open) {
  el('sidebar').classList.toggle('open', open);
  el('sidebar-backdrop').classList.toggle('hidden', !open);
}

function renderRooms() {
  const list = el('room-list');
  list.innerHTML = '';

  for (const room of state.rooms) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `room-item${room.id === state.activeRoomId ? ' active' : ''}`;

    const top = document.createElement('div');
    top.className = 'room-item-top';

    const title = document.createElement('span');
    title.textContent = room.name;
    top.appendChild(title);

    if (room.isPrivate) {
      const lock = document.createElement('span');
      lock.className = 'room-lock';
      lock.textContent = 'প্রাইভেট';
      top.appendChild(lock);
    }

    const preview = document.createElement('div');
    preview.className = 'room-item-preview';
    preview.textContent = room.lastMessage
      ? `${room.lastMessage.sender}: ${room.lastMessage.text}`
      : `কোড: ${room.code}`;

    btn.append(top, preview);
    btn.addEventListener('click', () => {
      joinRoom(room.id);
      openSidebar(false);
    });
    list.appendChild(btn);
  }
}

function appendMessage(msg) {
  const container = el('messages-list');
  const isMe = state.user && msg.sender === state.user.username;
  const isSystem = msg.sender === 'সিস্টেম';

  const row = document.createElement('div');
  row.className = `msg-row ${isSystem ? 'system' : isMe ? 'me' : 'other'}`;

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  if (!isMe && !isSystem) {
    const senderEl = document.createElement('div');
    senderEl.className = 'msg-sender';
    senderEl.textContent = msg.sender;
    bubble.appendChild(senderEl);
  }

  const textEl = document.createElement('div');
  textEl.textContent = msg.text;
  bubble.appendChild(textEl);

  if (!isSystem) {
    const timeEl = document.createElement('div');
    timeEl.className = 'msg-time';
    timeEl.textContent = formatTime(msg.createdAt);
    bubble.appendChild(timeEl);
  }

  row.appendChild(bubble);
  container.appendChild(row);
  container.scrollTop = container.scrollHeight;
}

function renderMessages(messages) {
  const container = el('messages-list');
  container.innerHTML = '';
  for (const msg of messages) {
    appendMessage(msg);
  }
}

function renderTyping() {
  const indicator = el('typing-indicator');
  if (state.typingUsers.size === 0) {
    indicator.classList.add('hidden');
    indicator.textContent = '';
    return;
  }
  const names = Array.from(state.typingUsers).join(', ');
  indicator.textContent = `${names} লিখছেন...`;
  indicator.classList.remove('hidden');
}

function joinRoom(roomId) {
  state.activeRoomId = roomId;
  localStorage.setItem(LAST_ROOM_KEY, roomId);
  state.typingUsers.clear();
  renderTyping();
  renderRooms();

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'join_room', roomId }));
  }
}

async function refreshRooms() {
  try {
    const data = await apiRequest('/api/rooms');
    state.rooms = data.rooms || [];
    if (!state.rooms.some((r) => r.id === state.activeRoomId)) {
      state.activeRoomId = 'general';
    }
    renderRooms();
  } catch (err) {
    showToast(err.message, true);
  }
}

function connectWebSocket() {
  if (!state.token) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.reconnectAttempts = 0;
    setConnectionStatus(true);
    joinRoom(state.activeRoomId || 'general');
  });

  ws.addEventListener('message', (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }

    if (payload.type === 'connected') {
      state.rooms = payload.rooms || state.rooms;
      renderRooms();
      return;
    }

    if (payload.type === 'room_list_updated') {
      refreshRooms();
      return;
    }

    if (payload.type === 'room_joined') {
      state.activeRoomId = payload.room.id;
      state.activeRoomCode = payload.room.code;
      el('active-room-name').textContent = payload.room.name;
      el('active-room-code').textContent = payload.room.code;
      el('online-count').textContent = `${payload.onlineUsers.length} জন অনলাইন`;
      renderMessages(payload.messages || []);
      renderRooms();
      return;
    }

    if (payload.type === 'presence' && payload.roomId === state.activeRoomId) {
      el('online-count').textContent = `${payload.onlineUsers.length} জন অনলাইন`;
      return;
    }

    if (payload.type === 'message' && payload.roomId === state.activeRoomId) {
      appendMessage(payload.message);
      state.typingUsers.delete(payload.message.sender);
      renderTyping();
      const targetRoom = state.rooms.find((r) => r.id === payload.roomId);
      if (targetRoom) {
        targetRoom.lastMessage = payload.message;
        renderRooms();
      }
      return;
    }

    if (payload.type === 'typing' && payload.roomId === state.activeRoomId) {
      if (payload.isTyping) {
        state.typingUsers.add(payload.username);
      } else {
        state.typingUsers.delete(payload.username);
      }
      renderTyping();
      return;
    }

    if (payload.type === 'error') {
      showToast(payload.error || 'ত্রুটি ঘটেছে।', true);
    }
  });

  ws.addEventListener('close', () => {
    setConnectionStatus(false);
    if (!state.token) return;
    const delay = Math.min(1000 * 2 ** state.reconnectAttempts, 10000);
    state.reconnectAttempts += 1;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connectWebSocket, delay);
  });
}

function sendTyping(isTyping) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.isTypingSent === isTyping) return;
  state.isTypingSent = isTyping;
  state.ws.send(JSON.stringify({ type: 'typing', isTyping }));
}

function openModal(id) {
  el(id).classList.remove('hidden');
}

function closeModal(id) {
  el(id).classList.add('hidden');
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const username = el('auth-username').value.trim();
  const password = el('auth-password').value;
  const errEl = el('auth-error');
  errEl.classList.add('hidden');

  try {
    const endpoint = state.authMode === 'login' ? '/api/login' : '/api/register';
    const data = await apiRequest(endpoint, {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem(TOKEN_KEY, state.token);
    showAppScreen();
    await refreshRooms();
    connectWebSocket();
    showToast(`স্বাগতম, ${state.user.username}!`);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

async function logout() {
  try {
    await apiRequest('/api/logout', { method: 'POST' });
  } catch {
    // ignore network failure during logout
  }
  clearTimeout(state.reconnectTimer);
  state.token = '';
  state.user = null;
  localStorage.removeItem(TOKEN_KEY);
  if (state.ws) {
    state.ws.close();
    state.ws = null;
  }
  showAuthScreen();
}

function setupEventListeners() {
  el('tab-login').addEventListener('click', () => setAuthMode('login'));
  el('tab-register').addEventListener('click', () => setAuthMode('register'));
  el('auth-form').addEventListener('submit', handleAuthSubmit);
  el('logout-btn').addEventListener('click', logout);

  el('menu-toggle').addEventListener('click', () => openSidebar(true));
  el('sidebar-backdrop').addEventListener('click', () => openSidebar(false));

  el('open-create-room').addEventListener('click', () => {
    openSidebar(false);
    openModal('modal-create-room');
  });
  el('open-join-room').addEventListener('click', () => {
    openSidebar(false);
    openModal('modal-join-room');
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  });

  el('create-room-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el('new-room-name').value.trim();
    const isPrivate = el('new-room-private').checked;
    try {
      const data = await apiRequest('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ name, isPrivate }),
      });
      closeModal('modal-create-room');
      el('create-room-form').reset();
      await refreshRooms();
      joinRoom(data.room.id);
      showToast(`নতুন রুম তৈরি হয়েছে! কোড: ${data.room.code}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  el('join-room-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = el('join-room-code').value.trim();
    try {
      const data = await apiRequest('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      closeModal('modal-join-room');
      el('join-room-form').reset();
      await refreshRooms();
      joinRoom(data.room.id);
      showToast(`"${data.room.name}" রুমে যোগ দিয়েছেন।`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  el('copy-room-code').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.activeRoomCode);
      showToast(`রুম কোড কপি হয়েছে: ${state.activeRoomCode}`);
    } catch {
      showToast(`রুম কোড: ${state.activeRoomCode}`);
    }
  });

  el('message-input').addEventListener('input', () => {
    sendTyping(true);
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => sendTyping(false), 1200);
  });

  el('message-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = el('message-input');
    const text = input.value.trim();
    if (!text) return;

    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showToast('ইন্টারনেট বা সার্ভারের সাথে সংযোগ নেই।', true);
      return;
    }

    state.ws.send(
      JSON.stringify({
        type: 'send_message',
        roomId: state.activeRoomId,
        text,
      })
    );
    input.value = '';
    sendTyping(false);
    clearTimeout(state.typingTimer);
  });

  // PWA install handling
  const triggerInstall = async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    el('install-pwa-btn').classList.add('hidden');
    el('install-pwa-sidebar').classList.add('hidden');
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    el('install-pwa-btn').classList.remove('hidden');
    el('install-pwa-sidebar').classList.remove('hidden');
  });

  el('install-pwa-btn').addEventListener('click', triggerInstall);
  el('install-pwa-sidebar').addEventListener('click', triggerInstall);
}

async function init() {
  setupEventListeners();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  if (state.token) {
    try {
      const data = await apiRequest('/api/me');
      state.user = data.user;
      showAppScreen();
      await refreshRooms();
      connectWebSocket();
      return;
    } catch {
      localStorage.removeItem(TOKEN_KEY);
      state.token = '';
    }
  }
  showAuthScreen();
}

init();
