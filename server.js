const express  = require('express');
const http     = require('http');
const { Server } = require('socket.io');
const path     = require('path');
const db       = require('./db');
const { authenticateOwner } = require('./auth');
const { hasPermission, canActOn, canSendPrivateTo } = require('./permissions');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*' },
  pingTimeout: 30000,
  pingInterval: 10000,
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// الصفحة الرئيسية → صفحة الدخول
app.get('/', (req, res) => res.redirect('/login.html'));

// ===================== الغرف الثابتة =====================
const STATIC_ROOMS = [
  { id: 'egypt',     name: '🇪🇬 مصر' },
  { id: 'arabs',     name: '🌍 كل العرب' },
  { id: 'youth',     name: '👥 شباب وبنات' },
  { id: 'butterfly', name: '🦋 فراشة' },
  { id: 'romantic',  name: '💕 رومانسية' },
];

// ===================== الذاكرة (RAM) =====================
const liveRooms    = {};   // roomId → { id, name, isPrivate, owner, messages[] }
const onlineUsers  = {};   // socketId → user
const privateChats = {};   // key → messages[]

STATIC_ROOMS.forEach(r => {
  liveRooms[r.id] = { ...r, isPrivate: false, owner: null, messages: [] };
});

// ===================== مساعدات =====================
const roleOrder = { owner: 0, moderator: 1, host: 2, vip: 3, member: 4, guest: 5 };

function getRoomList() {
  return Object.values(liveRooms).map(r => ({
    id: r.id,
    name: r.name,
    isPrivate: r.isPrivate,
    count: Object.values(onlineUsers).filter(u => u.room === r.id).length,
  }));
}

function getMemberList(roomId) {
  return Object.values(onlineUsers)
    .filter(u => u.room === roomId)
    .sort((a, b) => (roleOrder[a.role] ?? 5) - (roleOrder[b.role] ?? 5))
    .map(u => ({
      username: u.username,
      role: u.role,
      nameColor: u.nameColor,
      isGuest: u.isGuest,
      muted: u.muted,
    }));
}

function privateKey(a, b) { return [a, b].sort().join('__'); }

function systemMsg(roomId, text) {
  const msg = { type: 'system', text, time: Date.now() };
  if (liveRooms[roomId]) liveRooms[roomId].messages.push(msg);
  io.to(roomId).emit('message', msg);
}

function findUserByName(username) {
  return Object.values(onlineUsers).find(u => u.username === username);
}

// ===================== REST API =====================

// تسجيل
app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  res.json(db.registerUser(username, password));
});

// تسجيل دخول (فحص فقط)
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  res.json(db.loginUser(username, password));
});

// --- لوحة تحكم المالك ---

// قائمة الأعضاء المسجلين
app.get('/api/owner/users', authenticateOwner, (req, res) => {
  res.json({ ok: true, users: db.getAllUsers() });
});

// الأعضاء أونلاين الآن
app.get('/api/owner/online', authenticateOwner, (req, res) => {
  const users = Object.values(onlineUsers).map(u => ({
    username:   u.username,
    role:       u.role,
    room:       u.room,
    isGuest:    u.isGuest,
    muted:      u.muted,
    fingerprint: u.fingerprint,
    deviceInfo: u.deviceInfo,
    joinedAt:   u.joinedAt,
  }));
  res.json({ ok: true, users });
});

// المحادثات الخاصة
app.get('/api/owner/private-chats', authenticateOwner, (req, res) => {
  res.json({ ok: true, chats: privateChats });
});

// تعيين رول
app.post('/api/owner/set-role', authenticateOwner, (req, res) => {
  const { username, role } = req.body || {};
  const result = db.setUserRole(username, role);
  if (result.ok) {
    const u = findUserByName(username);
    if (u) {
      u.role = role;
      io.to(u.room).emit('members_update', getMemberList(u.room));
      io.to(u.socketId).emit('your_role_updated', { role });
    }
  }
  res.json(result);
});

// تعيين لون الاسم
app.post('/api/owner/set-color', authenticateOwner, (req, res) => {
  const { username, color } = req.body || {};
  const result = db.setUserColor(username, color);
  if (result.ok) {
    const u = findUserByName(username);
    if (u) {
      u.nameColor = color;
      io.to(u.room).emit('members_update', getMemberList(u.room));
      io.to(u.socketId).emit('your_color_updated', { color });
    }
  }
  res.json(result);
});

// حظر مستخدم
app.post('/api/owner/ban', authenticateOwner, (req, res) => {
  const { username } = req.body || {};
  db.banUser(username);
  const u = findUserByName(username);
  if (u) {
    io.to(u.socketId).emit('kicked', { reason: 'تم حظرك من قبل المالك' });
    io.sockets.sockets.get(u.socketId)?.disconnect(true);
  }
  res.json({ ok: true });
});

// رفع حظر
app.post('/api/owner/unban', authenticateOwner, (req, res) => {
  const { username } = req.body || {};
  res.json(db.unbanUser(username));
});

// كتم مستخدم (API)
app.post('/api/owner/mute', authenticateOwner, (req, res) => {
  const { username } = req.body || {};
  const u = findUserByName(username);
  if (u) {
    u.muted = true;
    io.to(u.socketId).emit('you_muted');
    io.to(u.room).emit('members_update', getMemberList(u.room));
  }
  res.json({ ok: true });
});

// رفع كتم (API)
app.post('/api/owner/unmute', authenticateOwner, (req, res) => {
  const { username } = req.body || {};
  const u = findUserByName(username);
  if (u) {
    u.muted = false;
    io.to(u.socketId).emit('you_unmuted');
    io.to(u.room).emit('members_update', getMemberList(u.room));
  }
  res.json({ ok: true });
});

// طرد مستخدم (API)
app.post('/api/owner/kick', authenticateOwner, (req, res) => {
  const { username, reason } = req.body || {};
  const u = findUserByName(username);
  if (u) {
    io.to(u.socketId).emit('kicked', { reason: reason || 'تم طردك من قبل المالك' });
    io.sockets.sockets.get(u.socketId)?.disconnect(true);
  }
  res.json({ ok: true });
});

// إعلان للجميع
app.post('/api/owner/broadcast', authenticateOwner, (req, res) => {
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.json({ ok: false, error: 'النص فارغ' });
  io.emit('announcement', { text: text.trim(), time: Date.now() });
  res.json({ ok: true });
});

// تغيير كلمة مرور المالك
app.post('/api/owner/change-password', authenticateOwner, (req, res) => {
  const { newPassword } = req.body || {};
  res.json(db.changeOwnerPassword(newPassword));
});

// ريست كامل
app.post('/api/owner/reset', authenticateOwner, (req, res) => {
  Object.values(liveRooms).forEach(r => { r.messages = []; });
  Object.keys(privateChats).forEach(k => delete privateChats[k]);
  Object.keys(liveRooms)
    .filter(id => liveRooms[id].isPrivate)
    .forEach(id => delete liveRooms[id]);
  io.emit('full_reset');
  res.json({ ok: true });
});

// ===================== Socket.io =====================
io.on('connection', (socket) => {

  // ==================== دخول ====================
  socket.on('join', (data) => {
    let user;

    if (data.isGuest) {
      const guestName = (data.username || '').trim() || `زائر_${Date.now() % 9999}`;
      // منع التكرار في نفس الغرفة
      const exists = findUserByName(guestName);
      const finalName = exists ? `${guestName}_${Math.floor(Math.random() * 99)}` : guestName;

      user = {
        socketId:   socket.id,
        username:   finalName,
        role:       'guest',
        nameColor:  null,
        isGuest:    true,
        room:       'egypt',
        muted:      false,
        fingerprint: data.fingerprint || '',
        deviceInfo: data.deviceInfo || {},
        joinedAt:   Date.now(),
      };
    } else {
      const result = db.loginUser(data.username, data.password);
      if (!result.ok)          { socket.emit('auth_error', result.error); return; }
      if (result.user.banned)  { socket.emit('auth_error', 'أنت محظور'); return; }

      // إذا كان متصلاً مسبقاً، افصل الجلسة القديمة
      const oldSession = findUserByName(result.user.username);
      if (oldSession) {
        io.to(oldSession.socketId).emit('kicked', { reason: 'تم الدخول من جهاز آخر' });
        io.sockets.sockets.get(oldSession.socketId)?.disconnect(true);
        delete onlineUsers[oldSession.socketId];
      }

      user = {
        socketId:   socket.id,
        username:   result.user.username,
        role:       result.user.role,
        nameColor:  result.user.nameColor,
        isGuest:    false,
        room:       'egypt',
        muted:      false,
        fingerprint: data.fingerprint || '',
        deviceInfo: data.deviceInfo || {},
        joinedAt:   Date.now(),
      };
    }

    onlineUsers[socket.id] = user;
    socket.join('egypt');

    socket.emit('joined', {
      user: {
        username:  user.username,
        role:      user.role,
        nameColor: user.nameColor,
        isGuest:   user.isGuest,
      },
      rooms:    getRoomList(),
      messages: liveRooms['egypt'].messages.slice(-100),
      members:  getMemberList('egypt'),
    });

    io.to('egypt').emit('members_update', getMemberList('egypt'));
    io.emit('rooms_update', getRoomList());
    systemMsg('egypt', `✦ ${user.username} دخل الغرفة`);
  });

  // ==================== تغيير الغرفة ====================
  socket.on('change_room', (roomId) => {
    const user = onlineUsers[socket.id];
    if (!user || !liveRooms[roomId]) return;

    // فحص إذا كانت غرفة خاصة
    if (liveRooms[roomId].isPrivate && !hasPermission(user.role, 'canJoinPrivateRoom')) {
      socket.emit('perm_error', { action: 'join_private', msg: '❌ الغرف الخاصة للأعضاء المسجلين فقط' });
      return;
    }

    const old = user.room;
    socket.leave(old);
    systemMsg(old, `✦ ${user.username} غادر الغرفة`);
    io.to(old).emit('members_update', getMemberList(old));

    user.room = roomId;
    socket.join(roomId);

    socket.emit('room_changed', {
      roomId,
      roomName: liveRooms[roomId].name,
      messages: liveRooms[roomId].messages.slice(-100),
      members:  getMemberList(roomId),
    });

    io.to(roomId).emit('members_update', getMemberList(roomId));
    io.emit('rooms_update', getRoomList());
    systemMsg(roomId, `✦ ${user.username} دخل الغرفة`);
  });

  // ==================== إنشاء غرفة ====================
  socket.on('create_room', (data) => {
    const user = onlineUsers[socket.id];
    if (!user) return;

    // فحص صلاحية إنشاء غرفة
    if (!hasPermission(user.role, 'canCreateRoom')) {
      socket.emit('perm_error', { action: 'create_room', msg: '❌ صلاحيتك لا تسمح بإنشاء غرف' });
      return;
    }

    const roomId   = 'pvt_' + Date.now();
    const roomName = ((data && data.name) || `غرفة ${user.username}`).slice(0, 30);
    liveRooms[roomId] = { id: roomId, name: roomName, isPrivate: true, owner: user.username, messages: [] };
    io.emit('rooms_update', getRoomList());
    socket.emit('room_created', { roomId, roomName });
  });

  // ==================== إرسال رسالة ====================
  socket.on('send_message', (data) => {
    const user = onlineUsers[socket.id];
    if (!user || user.muted || !liveRooms[user.room]) return;

    const text = ((data && data.text) || '').trim().slice(0, 500);
    if (!text) return;

    const msg = {
      type:      'chat',
      id:        `${Date.now()}_${socket.id.slice(0, 4)}`,
      username:  user.username,
      role:      user.role,
      nameColor: user.nameColor,
      text,
      time:      Date.now(),
    };

    liveRooms[user.room].messages.push(msg);
    // احتفظ بآخر 200 رسالة فقط
    if (liveRooms[user.room].messages.length > 200) {
      liveRooms[user.room].messages = liveRooms[user.room].messages.slice(-200);
    }
    io.to(user.room).emit('message', msg);
  });

  // ==================== رسالة خاصة ====================
  socket.on('private_message', (data) => {
    const sender = onlineUsers[socket.id];
    if (!sender || sender.muted) return;

    const text = ((data && data.text) || '').trim().slice(0, 500);
    if (!text || !data.to) return;

    // البحث عن المستقبل
    const recv = findUserByName(data.to);

    // فحص صلاحية الإرسال الخاص
    const receiverRole = recv ? recv.role : 'member'; // إذا أوفلاين نعامله كـ member
    if (!canSendPrivateTo(sender.role, receiverRole)) {
      socket.emit('perm_error', {
        action: 'private_message',
        msg: sender.role === 'guest'
          ? '❌ الزوار لا يمكنهم إرسال رسائل خاصة'
          : '❌ لا يمكنك إرسال رسالة خاصة لهذا المستخدم'
      });
      return;
    }

    const key = privateKey(sender.username, data.to);
    if (!privateChats[key]) privateChats[key] = [];
    const msg = { from: sender.username, to: data.to, text, time: Date.now() };
    privateChats[key].push(msg);

    socket.emit('private_message', msg);
    if (recv) io.to(recv.socketId).emit('private_message', msg);
  });

  // ==================== حذف رسالة ====================
  socket.on('delete_message', (data) => {
    const user = onlineUsers[socket.id];
    if (!user || !hasPermission(user.role, 'canDeleteMsg')) return;

    const room = liveRooms[user.room];
    if (!room) return;

    // moderator يحذف رسائل الرتب الأدنى فقط
    const targetMsg = room.messages.find(m => m.id === data.msgId);
    if (targetMsg && targetMsg.username) {
      const targetUser = findUserByName(targetMsg.username);
      const targetRole = targetUser ? targetUser.role : 'member';
      if (user.role !== 'owner' && !canActOn(user.role, targetRole)) {
        socket.emit('perm_error', { action: 'delete_msg', msg: '❌ لا يمكنك حذف رسالة هذا المستخدم' });
        return;
      }
    }

    room.messages = room.messages.filter(m => m.id !== data.msgId);
    io.to(user.room).emit('message_deleted', { msgId: data.msgId });
  });

  // ==================== كتم ====================
  socket.on('mute_user', (data) => {
    const admin = onlineUsers[socket.id];
    if (!admin || !hasPermission(admin.role, 'canMuteUsers')) return;

    const target = findUserByName(data.username);
    if (!target) return;

    // فحص هل يقدر يكتم هذا الدور
    if (!canActOn(admin.role, target.role)) {
      socket.emit('perm_error', { action: 'mute', msg: '❌ لا يمكنك كتم مستخدم برتبة أعلى أو مساوية لك' });
      return;
    }

    target.muted = true;
    io.to(target.socketId).emit('you_muted');
    io.to(target.room).emit('members_update', getMemberList(target.room));
  });

  // ==================== رفع كتم ====================
  socket.on('unmute_user', (data) => {
    const admin = onlineUsers[socket.id];
    if (!admin || !hasPermission(admin.role, 'canMuteUsers')) return;

    const target = findUserByName(data.username);
    if (!target || !canActOn(admin.role, target.role)) return;

    target.muted = false;
    io.to(target.socketId).emit('you_unmuted');
    io.to(target.room).emit('members_update', getMemberList(target.room));
  });

  // ==================== طرد ====================
  socket.on('kick_user', (data) => {
    const admin = onlineUsers[socket.id];
    if (!admin || !hasPermission(admin.role, 'canKickUsers')) return;

    const target = findUserByName(data.username);
    if (!target) return;

    if (!canActOn(admin.role, target.role)) {
      socket.emit('perm_error', { action: 'kick', msg: '❌ لا يمكنك طرد مستخدم برتبة أعلى أو مساوية لك' });
      return;
    }

    io.to(target.socketId).emit('kicked', { reason: data.reason || 'تم طردك من الغرفة' });
    io.sockets.sockets.get(target.socketId)?.disconnect(true);
  });

  // ==================== قطع الاتصال ====================
  socket.on('disconnect', () => {
    const user = onlineUsers[socket.id];
    if (!user) return;

    const room = user.room;
    delete onlineUsers[socket.id];

    if (liveRooms[room]) {
      io.to(room).emit('members_update', getMemberList(room));
      systemMsg(room, `✦ ${user.username} غادر الشات`);
    }
    io.emit('rooms_update', getRoomList());
  });
});

// ===================== تشغيل =====================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n✅ شات لايف شغال على: http://localhost:${PORT}`);
  console.log(`👑 المالك: admin / admin1234\n`);
});
