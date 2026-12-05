import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_MESSAGES_PER_ROOM = 300;

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash).split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function generateInviteCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function normalizeUsername(raw) {
  return String(raw || '').trim();
}

/**
 * File-backed store for users, sessions, chat rooms, and message history.
 */
export class ChatStore {
  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {
      users: {},
      sessions: {},
      rooms: {},
    };
    this._load();
    this._ensureDefaultRoom();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.data.users = parsed.users || {};
          this.data.sessions = parsed.sessions || {};
          this.data.rooms = parsed.rooms || {};
        }
      }
    } catch {
      // Fall back to empty state if file is unreadable/corrupted
    }
  }

  _save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  _ensureDefaultRoom() {
    if (!this.data.rooms.general) {
      this.data.rooms.general = {
        id: 'general',
        name: 'সাধারণ আড্ডা',
        code: 'GENERAL',
        isPrivate: false,
        createdBy: 'system',
        members: [],
        messages: [
          {
            id: crypto.randomUUID(),
            roomId: 'general',
            sender: 'সিস্টেম',
            text: 'স্বাগতম! ইন্টারনেট ব্যবহার করে এখানে রিয়েল-টাইমে মেসেজ পাঠাতে পারেন।',
            createdAt: new Date().toISOString(),
          },
        ],
      };
      this._save();
    }
  }

  registerUser(usernameRaw, passwordRaw) {
    const username = normalizeUsername(usernameRaw);
    const password = String(passwordRaw || '');

    if (username.length < 2 || username.length > 24) {
      return { ok: false, status: 400, error: 'ইউজারনেম ২ থেকে ২৪ অক্ষরের মধ্যে হতে হবে।' };
    }
    if (!/^[\p{L}\p{N}_.-]+$/u.test(username)) {
      return { ok: false, status: 400, error: 'ইউজারনেমে শুধু অক্ষর, সংখ্যা, _ . - ব্যবহার করা যাবে।' };
    }
    if (password.length < 4 || password.length > 64) {
      return { ok: false, status: 400, error: 'পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে।' };
    }

    const key = username.toLowerCase();
    if (this.data.users[key]) {
      return { ok: false, status: 409, error: 'এই ইউজারনেমটি আগে থেকেই আছে। অন্য নাম বা লগইন চেষ্টা করুন।' };
    }

    this.data.users[key] = {
      username,
      key,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
    };

    if (!this.data.rooms.general.members.includes(key)) {
      this.data.rooms.general.members.push(key);
    }

    const token = this._createSession(key);
    this._save();
    return { ok: true, user: { username, key }, token };
  }

  loginUser(usernameRaw, passwordRaw) {
    const username = normalizeUsername(usernameRaw);
    const password = String(passwordRaw || '');
    const key = username.toLowerCase();
    const user = this.data.users[key];

    if (!user || !verifyPassword(password, user.passwordHash)) {
      return { ok: false, status: 401, error: 'ইউজারনেম বা পাসওয়ার্ড সঠিক নয়।' };
    }

    const token = this._createSession(key);
    this._save();
    return { ok: true, user: { username: user.username, key: user.key }, token };
  }

  _createSession(userKey) {
    const token = crypto.randomBytes(24).toString('hex');
    this.data.sessions[token] = {
      userKey,
      createdAt: new Date().toISOString(),
    };
    return token;
  }

  getUserByToken(token) {
    if (!token) return null;
    const session = this.data.sessions[token];
    if (!session) return null;
    const user = this.data.users[session.userKey];
    if (!user) return null;
    return { username: user.username, key: user.key };
  }

  logoutToken(token) {
    if (token && this.data.sessions[token]) {
      delete this.data.sessions[token];
      this._save();
    }
  }

  listRoomsForUser(userKey) {
    return Object.values(this.data.rooms)
      .filter((room) => !room.isPrivate || room.members.includes(userKey))
      .map((room) => this._summarizeRoom(room));
  }

  createRoom(userKey, nameRaw, isPrivate = false) {
    const name = String(nameRaw || '').trim();
    if (name.length < 2 || name.length > 40) {
      return { ok: false, status: 400, error: 'রুমের নাম ২ থেকে ৪০ অক্ষরের মধ্যে হতে হবে।' };
    }

    const id = `room-${crypto.randomBytes(4).toString('hex')}`;
    let code = generateInviteCode();
    while (Object.values(this.data.rooms).some((r) => r.code === code)) {
      code = generateInviteCode();
    }

    const room = {
      id,
      name,
      code,
      isPrivate: Boolean(isPrivate),
      createdBy: userKey,
      members: [userKey],
      messages: [],
    };

    this.data.rooms[id] = room;
    this._save();
    return { ok: true, room: this._summarizeRoom(room) };
  }

  joinRoomByCode(userKey, codeOrIdRaw) {
    const query = String(codeOrIdRaw || '').trim();
    if (!query) {
      return { ok: false, status: 400, error: 'রুম কোড বা আইডি লিখুন।' };
    }

    const upper = query.toUpperCase();
    const room =
      this.data.rooms[query] ||
      Object.values(this.data.rooms).find((r) => r.code.toUpperCase() === upper);

    if (!room) {
      return { ok: false, status: 404, error: 'এই কোডের কোনো রুম পাওয়া যায়নি।' };
    }

    if (!room.members.includes(userKey)) {
      room.members.push(userKey);
      this._save();
    }

    return { ok: true, room: this._summarizeRoom(room) };
  }

  getRoom(roomId) {
    return this.data.rooms[roomId] || null;
  }

  canAccessRoom(userKey, roomId) {
    const room = this.data.rooms[roomId];
    if (!room) return false;
    if (!room.isPrivate) {
      if (!room.members.includes(userKey)) {
        room.members.push(userKey);
        this._save();
      }
      return true;
    }
    return room.members.includes(userKey);
  }

  addMessage(roomId, senderUsername, textRaw) {
    const room = this.data.rooms[roomId];
    if (!room) return null;

    const text = String(textRaw || '').trim();
    if (!text || text.length > 2000) return null;

    const msg = {
      id: crypto.randomUUID(),
      roomId,
      sender: senderUsername,
      text,
      createdAt: new Date().toISOString(),
    };

    room.messages.push(msg);
    if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
      room.messages = room.messages.slice(-MAX_MESSAGES_PER_ROOM);
    }
    this._save();
    return msg;
  }

  getMessages(roomId, limit = 80) {
    const room = this.data.rooms[roomId];
    if (!room) return [];
    return room.messages.slice(-limit);
  }

  _summarizeRoom(room) {
    const lastMessage = room.messages[room.messages.length - 1] || null;
    return {
      id: room.id,
      name: room.name,
      code: room.code,
      isPrivate: room.isPrivate,
      memberCount: room.members.length,
      lastMessage,
    };
  }
}
