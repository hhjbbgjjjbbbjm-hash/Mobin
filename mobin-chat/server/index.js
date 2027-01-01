import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { Server } from 'socket.io';
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 4000);
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const dataDir = process.env.DATA_DIR || path.join(root, '.data');
const uploadDir = process.env.UPLOAD_DIR || path.join(root, 'uploads');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });

// ---------- پایگاه داده: Supabase/PostgreSQL با DATABASE_URL، وگرنه PostgreSQL داخلی ----------
let db;
if (process.env.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL.includes('supabase') ? { rejectUnauthorized: false } : undefined });
  db = { query: (sql, params) => pool.query(sql, params), exec: (sql) => pool.query(sql) };
  console.log('اتصال به پایگاه داده PostgreSQL برقرار شد.');
} else {
  const lite = new PGlite(path.join(dataDir, 'pgdata'));
  await lite.waitReady;
  db = { query: (sql, params) => lite.query(sql, params), exec: (sql) => lite.exec(sql) };
  console.log('پایگاه داده داخلی PostgreSQL آماده شد.');
}
await db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params = []) => (await q(sql, params))[0] || null;

// ---------- کلید نشست ----------
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  const secretFile = path.join(dataDir, 'jwt-secret');
  if (fs.existsSync(secretFile)) JWT_SECRET = fs.readFileSync(secretFile, 'utf8').trim();
  else { JWT_SECRET = crypto.randomBytes(48).toString('hex'); fs.writeFileSync(secretFile, JWT_SECRET, { mode: 0o600 }); }
}
const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// ---------- ذخیره‌سازی فایل: Supabase Storage یا دیسک ----------
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY) : null;
const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'uploads';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true } });
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/uploads', express.static(uploadDir));
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: true, legacyHeaders: false, message: { error: 'درخواست‌های زیادی ارسال شده است؛ کمی صبر کنید.' } }));
const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 60, message: { error: 'تلاش‌های زیادی انجام شده است؛ کمی بعد دوباره امتحان کنید.' } });

const uid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const clean = (v, max = 2000) => String(v ?? '').replace(/<[^>]*>/g, '').trim().slice(0, max);
const err = (res, status, message) => res.status(status).json({ error: message });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); err(res, 500, 'خطای سرور رخ داد. دوباره تلاش کنید.'); });

function sign(user) { return jwt.sign({ sub: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '30d' }); }
async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return err(res, 401, 'برای ادامه وارد حساب خود شوید.');
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await one('SELECT * FROM users WHERE id=$1', [payload.sub]);
    if (!user) return err(res, 401, 'نشست شما معتبر نیست؛ دوباره وارد شوید.');
    if (user.is_banned) return err(res, 403, 'حساب شما مسدود شده است.');
    req.user = user; next();
  } catch { return err(res, 401, 'نشست شما منقضی شده است؛ دوباره وارد شوید.'); }
}
async function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return err(res, 403, 'دسترسی مدیر لازم است.');
  next();
}
const onlineUsers = new Map(); // userId -> تعداد اتصال‌ها
const isOnline = (id) => (onlineUsers.get(id) || 0) > 0;

async function publicUser(userId, viewerId = null) {
  const u = await one(`SELECT u.id,u.username,u.role,u.is_banned,u.last_seen_at,u.created_at,p.display_name,p.bio,p.avatar_url,p.privacy
    FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=$1`, [userId]);
  if (!u) return null;
  const privacy = typeof u.privacy === 'string' ? JSON.parse(u.privacy) : u.privacy;
  const self = viewerId === u.id;
  return {
    id: u.id, username: u.username, displayName: u.display_name, bio: u.bio, avatarUrl: u.avatar_url,
    role: u.role, isBanned: u.is_banned,
    online: self || privacy.showOnline !== false ? isOnline(u.id) : false,
    lastSeenAt: self || privacy.showLastSeen !== false ? u.last_seen_at : null,
    createdAt: u.created_at,
  };
}
async function mePayload(user) {
  const p = await one('SELECT * FROM profiles WHERE user_id=$1', [user.id]);
  const base = await publicUser(user.id, user.id);
  return { ...base, email: user.email, privacy: typeof p.privacy === 'string' ? JSON.parse(p.privacy) : p.privacy, settings: typeof p.settings === 'string' ? JSON.parse(p.settings) : p.settings };
}
async function notify(userId, type, title, body, data = {}) {
  if (!userId) return;
  const n = { id: uid(), user_id: userId, type, title, body, data, is_read: false, created_at: nowIso() };
  await q('INSERT INTO notifications(id,user_id,type,title,body,data) VALUES($1,$2,$3,$4,$5,$6)', [n.id, userId, type, title, body, JSON.stringify(data)]);
  io.to(`user:${userId}`).emit('notification', { id: n.id, type, title, body, data, isRead: false, createdAt: n.created_at });
}
async function isMember(conversationId, userId) {
  return one('SELECT role FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [conversationId, userId]);
}
async function memberIds(conversationId) {
  return (await q('SELECT user_id FROM conversation_members WHERE conversation_id=$1', [conversationId])).map((r) => r.user_id);
}
async function messagePayload(m, viewerId) {
  const sender = await publicUser(m.sender_id, viewerId);
  const reactions = await q('SELECT emoji,user_id FROM reactions WHERE message_id=$1', [m.id]);
  const reads = await q('SELECT user_id FROM message_reads WHERE message_id=$1', [m.id]);
  let replyTo = null;
  if (m.reply_to_id) {
    const r = await one('SELECT * FROM messages WHERE id=$1', [m.reply_to_id]);
    if (r) { const rs = await publicUser(r.sender_id, viewerId); replyTo = { id: r.id, body: r.is_deleted ? 'پیام حذف شده است.' : r.body, kind: r.kind, senderName: rs?.displayName || '' }; }
  }
  return {
    id: m.id, conversationId: m.conversation_id, senderId: m.sender_id, sender,
    kind: m.kind, body: m.is_deleted ? '' : m.body, fileUrl: m.is_deleted ? '' : m.file_url,
    fileName: m.file_name, fileSize: Number(m.file_size), mimeType: m.mime_type,
    replyTo, forwarded: !!m.forwarded_from_id, editedAt: m.edited_at, isDeleted: m.is_deleted,
    createdAt: m.created_at,
    reactions: reactions.map((r) => ({ emoji: r.emoji, userId: r.user_id })),
    readBy: reads.map((r) => r.user_id),
  };
}
async function conversationPayload(c, viewerId) {
  const members = await q('SELECT user_id,role FROM conversation_members WHERE conversation_id=$1 ORDER BY joined_at', [c.id]);
  const last = await one('SELECT * FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1', [c.id]);
  const unreadRow = await one(`SELECT COUNT(*)::int AS n FROM messages m WHERE m.conversation_id=$1 AND m.sender_id<>$2 AND m.is_deleted=FALSE
    AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id=m.id AND r.user_id=$2)`, [c.id, viewerId]);
  let title = c.title, avatarUrl = c.avatar_url, other = null;
  if (c.type === 'private') {
    const otherId = members.find((m) => m.user_id !== viewerId)?.user_id;
    other = otherId ? await publicUser(otherId, viewerId) : null;
    title = other?.displayName || 'کاربر حذف‌شده'; avatarUrl = other?.avatarUrl || '';
  }
  return {
    id: c.id, type: c.type, title, avatarUrl, description: c.description, inviteCode: c.invite_code,
    permissions: typeof c.permissions === 'string' ? JSON.parse(c.permissions) : c.permissions,
    createdBy: c.created_by, createdAt: c.created_at, other,
    myRole: members.find((m) => m.user_id === viewerId)?.role || null,
    memberCount: members.length,
    lastMessage: last ? await messagePayload(last, viewerId) : null,
    unreadCount: unreadRow?.n || 0,
  };
}

// ---------- بارگذاری فایل ----------
const BLOCKED_EXT = new Set(['exe','bat','cmd','sh','msi','dll','com','scr','ps1','vbs','jar','apk']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = (file.originalname.split('.').pop() || '').toLowerCase();
    if (BLOCKED_EXT.has(ext)) return cb(new Error('این نوع فایل مجاز نیست.'));
    cb(null, true);
  },
});
async function storeFile(file) {
  const ext = (file.originalname.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
  if (supabase) {
    const { error } = await supabase.storage.from(bucket).upload(name, file.buffer, { contentType: file.mimetype });
    if (error) throw error;
    return supabase.storage.from(bucket).getPublicUrl(name).data.publicUrl;
  }
  fs.writeFileSync(path.join(uploadDir, name), file.buffer);
  return `/uploads/${name}`;
}
const kindOf = (mime) => mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'voice' : 'file';

// ---------- احراز هویت ----------
app.post('/api/auth/register', authLimiter, wrap(async (req, res) => {
  const displayName = clean(req.body.displayName, 60);
  const username = clean(req.body.username, 32).toLowerCase();
  const email = clean(req.body.email, 120).toLowerCase();
  const password = String(req.body.password || '');
  if (!displayName) return err(res, 400, 'نام نمایشی را وارد کنید.');
  if (!/^[a-z0-9_]{3,32}$/.test(username)) return err(res, 400, 'نام کاربری باید ۳ تا ۳۲ نویسه انگلیسی، عدد یا زیرخط باشد.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err(res, 400, 'ایمیل معتبر وارد کنید.');
  if (password.length < 6) return err(res, 400, 'رمز عبور باید دست‌کم ۶ نویسه باشد.');
  if (await one('SELECT id FROM users WHERE username=$1', [username])) return err(res, 409, 'این نام کاربری قبلاً ثبت شده است.');
  if (await one('SELECT id FROM users WHERE email=$1', [email])) return err(res, 409, 'این ایمیل قبلاً ثبت شده است.');
  const count = await one('SELECT COUNT(*)::int AS n FROM users');
  const role = count.n === 0 || ADMIN_USERNAMES.includes(username) ? 'admin' : 'user';
  const id = uid();
  await q('INSERT INTO users(id,username,email,password_hash,role,last_seen_at) VALUES($1,$2,$3,$4,$5,NOW())',
    [id, username, email, bcrypt.hashSync(password, 12), role]);
  await q('INSERT INTO profiles(user_id,display_name) VALUES($1,$2)', [id, displayName]);
  const user = await one('SELECT * FROM users WHERE id=$1', [id]);
  res.status(201).json({ token: sign(user), user: await mePayload(user) });
}));
app.post('/api/auth/login', authLimiter, wrap(async (req, res) => {
  const login = clean(req.body.login, 120).toLowerCase();
  const password = String(req.body.password || '');
  const user = await one('SELECT * FROM users WHERE username=$1 OR email=$1', [login]);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) return err(res, 401, 'نام کاربری یا رمز عبور نادرست است.');
  if (user.is_banned) return err(res, 403, 'حساب شما مسدود شده است.');
  if (ADMIN_USERNAMES.includes(user.username) && user.role !== 'admin') {
    await q("UPDATE users SET role='admin' WHERE id=$1", [user.id]); user.role = 'admin';
  }
  await q('UPDATE users SET last_seen_at=NOW() WHERE id=$1', [user.id]);
  res.json({ token: sign(user), user: await mePayload(user) });
}));
app.get('/api/auth/me', auth, wrap(async (req, res) => res.json({ user: await mePayload(req.user) })));
app.post('/api/auth/logout', auth, wrap(async (req, res) => {
  await q('UPDATE users SET last_seen_at=NOW() WHERE id=$1', [req.user.id]);
  res.json({ ok: true, message: 'با موفقیت خارج شدید.' });
}));
app.post('/api/auth/change-password', auth, wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!bcrypt.compareSync(String(currentPassword || ''), req.user.password_hash)) return err(res, 400, 'رمز عبور فعلی نادرست است.');
  if (String(newPassword || '').length < 6) return err(res, 400, 'رمز عبور جدید باید دست‌کم ۶ نویسه باشد.');
  await q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(String(newPassword), 12), req.user.id]);
  res.json({ ok: true, message: 'رمز عبور تغییر کرد.' });
}));
app.post('/api/auth/forgot-password', authLimiter, wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const user = await one('SELECT * FROM users WHERE email=$1', [email]);
  // پاسخ همیشه یکسان است تا وجود حساب فاش نشود.
  let devResetUrl = null;
  if (user) {
    const token = crypto.randomBytes(32).toString('hex');
    await q('INSERT INTO password_resets(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,NOW() + INTERVAL \'1 hour\')',
      [uid(), user.id, crypto.createHash('sha256').update(token).digest('hex')]);
    const url = `${APP_URL}/?reset=${token}`;
    if (process.env.SMTP_HOST) {
      try {
        const nodemailer = await import('nodemailer').catch(() => null);
        if (nodemailer) {
          const transport = nodemailer.default.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined });
          await transport.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: email, subject: 'بازیابی رمز عبور MOBIN CHAT', text: `برای تعیین رمز جدید روی این لینک بزنید:\n${url}` });
        }
      } catch (e) { console.error('خطای ارسال ایمیل بازیابی:', e.message); }
    } else if (process.env.NODE_ENV !== 'production') devResetUrl = url;
  }
  res.json({ ok: true, message: 'اگر حسابی با این ایمیل وجود داشته باشد، لینک بازیابی ارسال شد.', devResetUrl });
}));
app.post('/api/auth/reset-password', authLimiter, wrap(async (req, res) => {
  const tokenHash = crypto.createHash('sha256').update(String(req.body.token || '')).digest('hex');
  const row = await one('SELECT * FROM password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>NOW()', [tokenHash]);
  if (!row) return err(res, 400, 'لینک بازیابی معتبر نیست یا منقضی شده است.');
  if (String(req.body.newPassword || '').length < 6) return err(res, 400, 'رمز عبور جدید باید دست‌کم ۶ نویسه باشد.');
  await q('UPDATE users SET password_hash=$1 WHERE id=$2', [bcrypt.hashSync(String(req.body.newPassword), 12), row.user_id]);
  await q('UPDATE password_resets SET used_at=NOW() WHERE id=$1', [row.id]);
  res.json({ ok: true, message: 'رمز عبور جدید ذخیره شد؛ حالا وارد شوید.' });
}));

// ---------- کاربران، جستجو، پروفایل، مخاطبین ----------
app.get('/api/users/search', auth, wrap(async (req, res) => {
  const term = clean(req.query.q, 60).toLowerCase().replace(/^@/, '');
  if (!term) return res.json({ users: [] });
  const rows = await q(`SELECT u.id FROM users u JOIN profiles p ON p.user_id=u.id
    WHERE u.id<>$1 AND u.is_banned=FALSE AND (LOWER(u.username) LIKE $2 OR LOWER(p.display_name) LIKE $2)
    ORDER BY u.username LIMIT 30`, [req.user.id, `%${term}%`]);
  res.json({ users: await Promise.all(rows.map((r) => publicUser(r.id, req.user.id))) });
}));
app.get('/api/users/:id', auth, wrap(async (req, res) => {
  const user = await publicUser(req.params.id, req.user.id);
  if (!user) return err(res, 404, 'کاربر پیدا نشد.');
  const blocked = await one('SELECT 1 FROM blocked_users WHERE blocker_id=$1 AND blocked_id=$2', [req.user.id, req.params.id]);
  const contact = await one('SELECT 1 FROM contacts WHERE owner_id=$1 AND contact_id=$2', [req.user.id, req.params.id]);
  res.json({ user: { ...user, isBlockedByMe: !!blocked, isContact: !!contact } });
}));
app.put('/api/profile', auth, wrap(async (req, res) => {
  const displayName = clean(req.body.displayName, 60);
  const bio = clean(req.body.bio, 300);
  if (!displayName) return err(res, 400, 'نام نمایشی نمی‌تواند خالی باشد.');
  const privacy = req.body.privacy && typeof req.body.privacy === 'object' ? { showOnline: req.body.privacy.showOnline !== false, showLastSeen: req.body.privacy.showLastSeen !== false } : null;
  const settings = req.body.settings && typeof req.body.settings === 'object' ? { notifications: req.body.settings.notifications !== false, sound: req.body.settings.sound !== false, theme: req.body.settings.theme === 'light' ? 'light' : 'dark' } : null;
  await q(`UPDATE profiles SET display_name=$1,bio=$2,
    privacy=COALESCE($3::jsonb,privacy),settings=COALESCE($4::jsonb,settings) WHERE user_id=$5`,
    [displayName, bio, privacy ? JSON.stringify(privacy) : null, settings ? JSON.stringify(settings) : null, req.user.id]);
  res.json({ user: await mePayload(req.user), message: 'پروفایل ذخیره شد.' });
}));
app.post('/api/profile/avatar', auth, upload.single('file'), wrap(async (req, res) => {
  if (!req.file || !req.file.mimetype.startsWith('image/')) return err(res, 400, 'یک تصویر معتبر انتخاب کنید.');
  const url = await storeFile(req.file);
  await q('UPDATE profiles SET avatar_url=$1 WHERE user_id=$2', [url, req.user.id]);
  res.json({ user: await mePayload(req.user), message: 'تصویر پروفایل تغییر کرد.' });
}));
app.get('/api/contacts', auth, wrap(async (req, res) => {
  const rows = await q('SELECT contact_id FROM contacts WHERE owner_id=$1 ORDER BY created_at DESC', [req.user.id]);
  res.json({ contacts: await Promise.all(rows.map((r) => publicUser(r.contact_id, req.user.id))) });
}));
app.post('/api/contacts/:userId', auth, wrap(async (req, res) => {
  if (req.params.userId === req.user.id) return err(res, 400, 'نمی‌توانید خودتان را به مخاطبین اضافه کنید.');
  if (!(await one('SELECT id FROM users WHERE id=$1', [req.params.userId]))) return err(res, 404, 'کاربر پیدا نشد.');
  await q('INSERT INTO contacts(owner_id,contact_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, req.params.userId]);
  res.json({ ok: true, message: 'به مخاطبین اضافه شد.' });
}));
app.delete('/api/contacts/:userId', auth, wrap(async (req, res) => {
  await q('DELETE FROM contacts WHERE owner_id=$1 AND contact_id=$2', [req.user.id, req.params.userId]);
  res.json({ ok: true, message: 'از مخاطبین حذف شد.' });
}));
app.post('/api/users/:id/block', auth, wrap(async (req, res) => {
  await q('INSERT INTO blocked_users(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.user.id, req.params.id]);
  res.json({ ok: true, message: 'کاربر مسدود شد.' });
}));
app.delete('/api/users/:id/block', auth, wrap(async (req, res) => {
  await q('DELETE FROM blocked_users WHERE blocker_id=$1 AND blocked_id=$2', [req.user.id, req.params.id]);
  res.json({ ok: true, message: 'مسدودی کاربر برداشته شد.' });
}));
app.get('/api/blocked', auth, wrap(async (req, res) => {
  const rows = await q('SELECT blocked_id FROM blocked_users WHERE blocker_id=$1', [req.user.id]);
  res.json({ users: await Promise.all(rows.map((r) => publicUser(r.blocked_id, req.user.id))) });
}));
app.post('/api/reports', auth, wrap(async (req, res) => {
  const reason = clean(req.body.reason, 500);
  if (!reason) return err(res, 400, 'دلیل گزارش را بنویسید.');
  await q('INSERT INTO reports(id,reporter_id,reported_user_id,message_id,reason) VALUES($1,$2,$3,$4,$5)',
    [uid(), req.user.id, req.body.reportedUserId || null, req.body.messageId || null, reason]);
  res.status(201).json({ ok: true, message: 'گزارش شما ثبت شد.' });
}));

// ---------- گفتگوها و پیام‌ها ----------
app.get('/api/conversations', auth, wrap(async (req, res) => {
  const rows = await q(`SELECT c.* FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id
    WHERE m.user_id=$1 ORDER BY COALESCE((SELECT MAX(created_at) FROM messages WHERE conversation_id=c.id), c.created_at) DESC`, [req.user.id]);
  res.json({ conversations: await Promise.all(rows.map((c) => conversationPayload(c, req.user.id))) });
}));
app.post('/api/conversations/private', auth, wrap(async (req, res) => {
  const otherId = String(req.body.userId || '');
  if (otherId === req.user.id) return err(res, 400, 'نمی‌توانید با خودتان گفتگو کنید.');
  const other = await one('SELECT id FROM users WHERE id=$1 AND is_banned=FALSE', [otherId]);
  if (!other) return err(res, 404, 'کاربر پیدا نشد.');
  if (await one('SELECT 1 FROM blocked_users WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)', [req.user.id, otherId]))
    return err(res, 403, 'به دلیل مسدودی، امکان گفتگو با این کاربر نیست.');
  const existing = await one(`SELECT c.* FROM conversations c
    JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
    JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
    WHERE c.type='private' LIMIT 1`, [req.user.id, otherId]);
  if (existing) return res.json({ conversation: await conversationPayload(existing, req.user.id) });
  const id = uid();
  await q("INSERT INTO conversations(id,type,created_by) VALUES($1,'private',$2)", [id, req.user.id]);
  await q('INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,$3),($1,$4,$3)', [id, req.user.id, 'member', otherId]);
  const c = await one('SELECT * FROM conversations WHERE id=$1', [id]);
  res.status(201).json({ conversation: await conversationPayload(c, req.user.id) });
}));
app.get('/api/conversations/:id/messages', auth, wrap(async (req, res) => {
  if (!(await isMember(req.params.id, req.user.id))) return err(res, 403, 'به این گفتگو دسترسی ندارید.');
  const term = clean(req.query.q, 100);
  const rows = term
    ? await q('SELECT * FROM messages WHERE conversation_id=$1 AND is_deleted=FALSE AND body ILIKE $2 ORDER BY created_at DESC LIMIT 100', [req.params.id, `%${term}%`])
    : await q('SELECT * FROM messages WHERE conversation_id=$1 ORDER BY created_at ASC LIMIT 500', [req.params.id]);
  res.json({ messages: await Promise.all(rows.map((m) => messagePayload(m, req.user.id))) });
}));
async function deliverMessage(message, sender) {
  const payload = await messagePayload(message, sender.id);
  const members = await memberIds(message.conversation_id);
  for (const memberId of members) io.to(`user:${memberId}`).emit('message:new', payload);
  const conv = await one('SELECT * FROM conversations WHERE id=$1', [message.conversation_id]);
  const senderProfile = await publicUser(sender.id, sender.id);
  for (const memberId of members) {
    if (memberId === sender.id) continue;
    const title = conv.type === 'group' ? `پیام گروهی در «${conv.title}»` : `پیام جدید از ${senderProfile.displayName}`;
    const body = message.kind === 'text' ? message.body.slice(0, 120) : message.kind === 'image' ? 'یک عکس ارسال کرد.' : message.kind === 'video' ? 'یک ویدیو ارسال کرد.' : message.kind === 'voice' ? 'یک پیام صوتی ارسال کرد.' : 'یک فایل ارسال کرد.';
    await notify(memberId, conv.type === 'group' ? 'group_message' : 'message', title, body, { conversationId: conv.id });
  }
  return payload;
}
app.post('/api/conversations/:id/messages', auth, upload.single('file'), wrap(async (req, res) => {
  const conv = await one('SELECT * FROM conversations WHERE id=$1', [req.params.id]);
  if (!conv) return err(res, 404, 'گفتگو پیدا نشد.');
  const membership = await isMember(conv.id, req.user.id);
  if (!membership) return err(res, 403, 'به این گفتگو دسترسی ندارید.');
  const perms = typeof conv.permissions === 'string' ? JSON.parse(conv.permissions) : conv.permissions;
  if (conv.type === 'group' && perms.onlyAdminsCanSend && membership.role === 'member')
    return err(res, 403, 'در این گروه فقط مدیرها می‌توانند پیام بفرستند.');
  if (conv.type === 'private') {
    const otherId = (await memberIds(conv.id)).find((id) => id !== req.user.id);
    if (otherId && await one('SELECT 1 FROM blocked_users WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)', [req.user.id, otherId]))
      return err(res, 403, 'به دلیل مسدودی، امکان ارسال پیام نیست.');
  }
  const body = clean(req.body.body, 5000);
  if (!body && !req.file) return err(res, 400, 'پیام نمی‌تواند خالی باشد.');
  let fileUrl = '', kind = 'text';
  if (req.file) { fileUrl = await storeFile(req.file); kind = kindOf(req.file.mimetype); }
  const id = uid();
  await q(`INSERT INTO messages(id,conversation_id,sender_id,kind,body,file_url,file_name,file_size,mime_type,reply_to_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, conv.id, req.user.id, kind, body, fileUrl, req.file?.originalname || '', req.file?.size || 0, req.file?.mimetype || '', req.body.replyToId || null]);
  const message = await one('SELECT * FROM messages WHERE id=$1', [id]);
  res.status(201).json({ message: await deliverMessage(message, req.user) });
}));
app.put('/api/messages/:id', auth, wrap(async (req, res) => {
  const m = await one('SELECT * FROM messages WHERE id=$1', [req.params.id]);
  if (!m) return err(res, 404, 'پیام پیدا نشد.');
  if (m.sender_id !== req.user.id) return err(res, 403, 'فقط فرستنده می‌تواند پیام را ویرایش کند.');
  const body = clean(req.body.body, 5000);
  if (!body) return err(res, 400, 'متن پیام نمی‌تواند خالی باشد.');
  await q('UPDATE messages SET body=$1,edited_at=NOW() WHERE id=$2', [body, m.id]);
  const updated = await one('SELECT * FROM messages WHERE id=$1', [m.id]);
  const payload = await messagePayload(updated, req.user.id);
  for (const memberId of await memberIds(m.conversation_id)) io.to(`user:${memberId}`).emit('message:updated', payload);
  res.json({ message: payload });
}));
app.delete('/api/messages/:id', auth, wrap(async (req, res) => {
  const m = await one('SELECT * FROM messages WHERE id=$1', [req.params.id]);
  if (!m) return err(res, 404, 'پیام پیدا نشد.');
  const membership = await isMember(m.conversation_id, req.user.id);
  if (m.sender_id !== req.user.id && membership?.role === 'member' && req.user.role !== 'admin')
    return err(res, 403, 'اجازه حذف این پیام را ندارید.');
  await q("UPDATE messages SET is_deleted=TRUE,body='',file_url='' WHERE id=$1", [m.id]);
  const updated = await one('SELECT * FROM messages WHERE id=$1', [m.id]);
  const payload = await messagePayload(updated, req.user.id);
  for (const memberId of await memberIds(m.conversation_id)) io.to(`user:${memberId}`).emit('message:updated', payload);
  res.json({ message: payload });
}));
app.post('/api/messages/:id/react', auth, wrap(async (req, res) => {
  const m = await one('SELECT * FROM messages WHERE id=$1', [req.params.id]);
  if (!m || !(await isMember(m.conversation_id, req.user.id))) return err(res, 404, 'پیام پیدا نشد.');
  const emoji = clean(req.body.emoji, 8);
  if (!emoji) return err(res, 400, 'ایموجی را انتخاب کنید.');
  const existing = await one('SELECT 1 FROM reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3', [m.id, req.user.id, emoji]);
  if (existing) await q('DELETE FROM reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3', [m.id, req.user.id, emoji]);
  else await q('INSERT INTO reactions(message_id,user_id,emoji) VALUES($1,$2,$3)', [m.id, req.user.id, emoji]);
  const payload = await messagePayload(m, req.user.id);
  for (const memberId of await memberIds(m.conversation_id)) io.to(`user:${memberId}`).emit('message:updated', payload);
  res.json({ message: payload });
}));
app.post('/api/messages/:id/forward', auth, wrap(async (req, res) => {
  const m = await one('SELECT * FROM messages WHERE id=$1 AND is_deleted=FALSE', [req.params.id]);
  if (!m || !(await isMember(m.conversation_id, req.user.id))) return err(res, 404, 'پیام پیدا نشد.');
  const targetId = String(req.body.conversationId || '');
  if (!(await isMember(targetId, req.user.id))) return err(res, 403, 'به گفتگوی مقصد دسترسی ندارید.');
  const id = uid();
  await q(`INSERT INTO messages(id,conversation_id,sender_id,kind,body,file_url,file_name,file_size,mime_type,forwarded_from_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, targetId, req.user.id, m.kind, m.body, m.file_url, m.file_name, m.file_size, m.mime_type, m.id]);
  const message = await one('SELECT * FROM messages WHERE id=$1', [id]);
  res.status(201).json({ message: await deliverMessage(message, req.user) });
}));
app.post('/api/conversations/:id/read', auth, wrap(async (req, res) => {
  if (!(await isMember(req.params.id, req.user.id))) return err(res, 403, 'به این گفتگو دسترسی ندارید.');
  const rows = await q('SELECT id,sender_id FROM messages WHERE conversation_id=$1 AND sender_id<>$2', [req.params.id, req.user.id]);
  for (const r of rows) await q('INSERT INTO message_reads(message_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [r.id, req.user.id]);
  for (const memberId of await memberIds(req.params.id)) io.to(`user:${memberId}`).emit('conversation:read', { conversationId: req.params.id, userId: req.user.id });
  res.json({ ok: true });
}));

// ---------- گروه‌ها ----------
async function syncGroupMember(groupId, userId, role) {
  await q('INSERT INTO group_members(group_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT (group_id,user_id) DO UPDATE SET role=$3', [groupId, userId, role]);
}
app.post('/api/groups', auth, upload.single('file'), wrap(async (req, res) => {
  const name = clean(req.body.name, 80);
  const description = clean(req.body.description, 500);
  if (!name) return err(res, 400, 'نام گروه را وارد کنید.');
  let memberIdsInput = [];
  try { memberIdsInput = JSON.parse(req.body.memberIds || '[]'); } catch { memberIdsInput = []; }
  const avatarUrl = req.file ? await storeFile(req.file) : '';
  const id = uid(); const inviteCode = crypto.randomBytes(6).toString('hex');
  await q("INSERT INTO conversations(id,type,title,avatar_url,description,invite_code,created_by) VALUES($1,'group',$2,$3,$4,$5,$6)",
    [id, name, avatarUrl, description, inviteCode, req.user.id]);
  await q('INSERT INTO groups(id,conversation_id,name,description,avatar_url,invite_code,owner_id) VALUES($1,$1,$2,$3,$4,$5,$6)',
    [id, name, description, avatarUrl, inviteCode, req.user.id]);
  await q("INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,'owner')", [id, req.user.id]);
  await syncGroupMember(id, req.user.id, 'owner');
  for (const memberId of [...new Set(memberIdsInput)].filter((x) => x !== req.user.id)) {
    if (await one('SELECT id FROM users WHERE id=$1', [memberId])) {
      await q("INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT DO NOTHING", [id, memberId]);
      await syncGroupMember(id, memberId, 'member');
      await notify(memberId, 'group_added', 'به یک گروه اضافه شدید', `شما به گروه «${name}» اضافه شدید.`, { conversationId: id });
    }
  }
  const c = await one('SELECT * FROM conversations WHERE id=$1', [id]);
  res.status(201).json({ conversation: await conversationPayload(c, req.user.id) });
}));
app.get('/api/groups/:id/members', auth, wrap(async (req, res) => {
  if (!(await isMember(req.params.id, req.user.id))) return err(res, 403, 'عضو این گروه نیستید.');
  const rows = await q('SELECT user_id,role FROM conversation_members WHERE conversation_id=$1 ORDER BY joined_at', [req.params.id]);
  const members = [];
  for (const r of rows) members.push({ ...(await publicUser(r.user_id, req.user.id)), groupRole: r.role });
  res.json({ members });
}));
app.post('/api/groups/:id/members', auth, wrap(async (req, res) => {
  const membership = await isMember(req.params.id, req.user.id);
  if (!membership || membership.role === 'member') return err(res, 403, 'فقط مدیر گروه می‌تواند عضو اضافه کند.');
  const userId = String(req.body.userId || '');
  if (!(await one('SELECT id FROM users WHERE id=$1', [userId]))) return err(res, 404, 'کاربر پیدا نشد.');
  await q("INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT DO NOTHING", [req.params.id, userId]);
  await syncGroupMember(req.params.id, userId, 'member');
  const conv = await one('SELECT title FROM conversations WHERE id=$1', [req.params.id]);
  await notify(userId, 'group_added', 'به یک گروه اضافه شدید', `شما به گروه «${conv.title}» اضافه شدید.`, { conversationId: req.params.id });
  res.json({ ok: true, message: 'عضو اضافه شد.' });
}));
app.delete('/api/groups/:id/members/:userId', auth, wrap(async (req, res) => {
  const membership = await isMember(req.params.id, req.user.id);
  const target = await isMember(req.params.id, req.params.userId);
  if (!target) return err(res, 404, 'این کاربر عضو گروه نیست.');
  if (target.role === 'owner') return err(res, 400, 'مالک گروه را نمی‌توان حذف کرد.');
  if (req.params.userId !== req.user.id && (!membership || membership.role === 'member')) return err(res, 403, 'اجازه حذف عضو را ندارید.');
  await q('DELETE FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [req.params.id, req.params.userId]);
  await q('DELETE FROM group_members WHERE group_id=$1 AND user_id=$2', [req.params.id, req.params.userId]);
  res.json({ ok: true, message: req.params.userId === req.user.id ? 'از گروه خارج شدید.' : 'عضو حذف شد.' });
}));
app.put('/api/groups/:id', auth, upload.single('file'), wrap(async (req, res) => {
  const membership = await isMember(req.params.id, req.user.id);
  if (!membership || membership.role === 'member') return err(res, 403, 'فقط مدیر گروه می‌تواند گروه را ویرایش کند.');
  const conv = await one("SELECT * FROM conversations WHERE id=$1 AND type='group'", [req.params.id]);
  if (!conv) return err(res, 404, 'گروه پیدا نشد.');
  const name = clean(req.body.name, 80) || conv.title;
  const description = clean(req.body.description, 500);
  const avatarUrl = req.file ? await storeFile(req.file) : conv.avatar_url;
  let permissions = typeof conv.permissions === 'string' ? JSON.parse(conv.permissions) : conv.permissions;
  if (req.body.onlyAdminsCanSend !== undefined) permissions = { onlyAdminsCanSend: req.body.onlyAdminsCanSend === 'true' || req.body.onlyAdminsCanSend === true };
  await q('UPDATE conversations SET title=$1,description=$2,avatar_url=$3,permissions=$4 WHERE id=$5', [name, description, avatarUrl, JSON.stringify(permissions), conv.id]);
  await q('UPDATE groups SET name=$1,description=$2,avatar_url=$3,permissions=$4 WHERE id=$5', [name, description, avatarUrl, JSON.stringify(permissions), conv.id]);
  const updated = await one('SELECT * FROM conversations WHERE id=$1', [conv.id]);
  res.json({ conversation: await conversationPayload(updated, req.user.id), message: 'گروه ذخیره شد.' });
}));
app.post('/api/groups/:id/members/:userId/role', auth, wrap(async (req, res) => {
  const membership = await isMember(req.params.id, req.user.id);
  if (!membership || membership.role !== 'owner') return err(res, 403, 'فقط مالک گروه می‌تواند دسترسی‌ها را تغییر دهد.');
  const role = req.body.role === 'admin' ? 'admin' : 'member';
  const target = await isMember(req.params.id, req.params.userId);
  if (!target || target.role === 'owner') return err(res, 400, 'تغییر دسترسی این عضو ممکن نیست.');
  await q('UPDATE conversation_members SET role=$1 WHERE conversation_id=$2 AND user_id=$3', [role, req.params.id, req.params.userId]);
  await syncGroupMember(req.params.id, req.params.userId, role);
  res.json({ ok: true, message: role === 'admin' ? 'عضو مدیر شد.' : 'دسترسی مدیر برداشته شد.' });
}));
app.post('/api/groups/join/:code', auth, wrap(async (req, res) => {
  const conv = await one("SELECT * FROM conversations WHERE invite_code=$1 AND type='group'", [req.params.code]);
  if (!conv) return err(res, 404, 'لینک دعوت معتبر نیست.');
  await q("INSERT INTO conversation_members(conversation_id,user_id,role) VALUES($1,$2,'member') ON CONFLICT DO NOTHING", [conv.id, req.user.id]);
  await syncGroupMember(conv.id, req.user.id, (await isMember(conv.id, req.user.id)).role);
  res.json({ conversation: await conversationPayload(conv, req.user.id), message: 'به گروه پیوستید.' });
}));
app.delete('/api/groups/:id', auth, wrap(async (req, res) => {
  const membership = await isMember(req.params.id, req.user.id);
  if ((!membership || membership.role !== 'owner') && req.user.role !== 'admin') return err(res, 403, 'فقط مالک گروه می‌تواند گروه را حذف کند.');
  await q('DELETE FROM conversations WHERE id=$1', [req.params.id]);
  res.json({ ok: true, message: 'گروه حذف شد.' });
}));

// ---------- اعلان‌ها ----------
app.get('/api/notifications', auth, wrap(async (req, res) => {
  const rows = await q('SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [req.user.id]);
  res.json({ notifications: rows.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, data: typeof n.data === 'string' ? JSON.parse(n.data) : n.data, isRead: n.is_read, createdAt: n.created_at })) });
}));
app.post('/api/notifications/read-all', auth, wrap(async (req, res) => {
  await q('UPDATE notifications SET is_read=TRUE WHERE user_id=$1', [req.user.id]);
  res.json({ ok: true });
}));

// ---------- پنل مدیریت ----------
app.get('/api/admin/stats', auth, adminOnly, wrap(async (req, res) => {
  const users = await one('SELECT COUNT(*)::int AS n FROM users');
  const messages = await one('SELECT COUNT(*)::int AS n FROM messages WHERE is_deleted=FALSE');
  const groups = await one('SELECT COUNT(*)::int AS n FROM groups');
  const today = await one("SELECT COUNT(*)::int AS n FROM messages WHERE created_at >= CURRENT_DATE");
  const newUsers = await one("SELECT COUNT(*)::int AS n FROM users WHERE created_at >= CURRENT_DATE");
  const openReports = await one("SELECT COUNT(*)::int AS n FROM reports WHERE status='open'");
  res.json({ stats: { users: users.n, messages: messages.n, groups: groups.n, messagesToday: today.n, newUsersToday: newUsers.n, openReports: openReports.n, onlineNow: [...onlineUsers.values()].filter((n) => n > 0).length } });
}));
app.get('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
  const rows = await q('SELECT id FROM users ORDER BY created_at DESC LIMIT 200');
  res.json({ users: await Promise.all(rows.map((r) => publicUser(r.id, req.user.id))) });
}));
app.post('/api/admin/users/:id/ban', auth, adminOnly, wrap(async (req, res) => {
  if (req.params.id === req.user.id) return err(res, 400, 'نمی‌توانید خودتان را مسدود کنید.');
  await q('UPDATE users SET is_banned=TRUE WHERE id=$1', [req.params.id]);
  io.to(`user:${req.params.id}`).emit('account:banned');
  res.json({ ok: true, message: 'کاربر مسدود شد.' });
}));
app.post('/api/admin/users/:id/unban', auth, adminOnly, wrap(async (req, res) => {
  await q('UPDATE users SET is_banned=FALSE WHERE id=$1', [req.params.id]);
  res.json({ ok: true, message: 'مسدودی کاربر برداشته شد.' });
}));
app.delete('/api/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
  if (req.params.id === req.user.id) return err(res, 400, 'نمی‌توانید حساب خودتان را حذف کنید.');
  await q('DELETE FROM users WHERE id=$1', [req.params.id]);
  res.json({ ok: true, message: 'حساب کاربر حذف شد.' });
}));
app.get('/api/admin/groups', auth, adminOnly, wrap(async (req, res) => {
  const rows = await q("SELECT * FROM conversations WHERE type='group' ORDER BY created_at DESC LIMIT 200");
  const groups = [];
  for (const c of rows) {
    const count = await one('SELECT COUNT(*)::int AS n FROM conversation_members WHERE conversation_id=$1', [c.id]);
    groups.push({ id: c.id, title: c.title, description: c.description, avatarUrl: c.avatar_url, memberCount: count.n, createdAt: c.created_at });
  }
  res.json({ groups });
}));
app.delete('/api/admin/groups/:id', auth, adminOnly, wrap(async (req, res) => {
  await q('DELETE FROM conversations WHERE id=$1', [req.params.id]);
  res.json({ ok: true, message: 'گروه حذف شد.' });
}));
app.get('/api/admin/reports', auth, adminOnly, wrap(async (req, res) => {
  const rows = await q('SELECT * FROM reports ORDER BY created_at DESC LIMIT 200');
  const reports = [];
  for (const r of rows) {
    reports.push({
      id: r.id, reason: r.reason, status: r.status, createdAt: r.created_at, messageId: r.message_id,
      reporter: await publicUser(r.reporter_id, req.user.id),
      reportedUser: r.reported_user_id ? await publicUser(r.reported_user_id, req.user.id) : null,
    });
  }
  res.json({ reports });
}));
app.post('/api/admin/reports/:id/resolve', auth, adminOnly, wrap(async (req, res) => {
  const report = await one('SELECT * FROM reports WHERE id=$1', [req.params.id]);
  if (!report) return err(res, 404, 'گزارش پیدا نشد.');
  if (req.body.deleteMessage && report.message_id)
    await q("UPDATE messages SET is_deleted=TRUE,body='',file_url='' WHERE id=$1", [report.message_id]);
  await q("UPDATE reports SET status='resolved' WHERE id=$1", [report.id]);
  res.json({ ok: true, message: 'گزارش رسیدگی شد.' });
}));

// ---------- بلادرنگ ----------
io.use(async (socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth?.token || '', JWT_SECRET);
    const user = await one('SELECT * FROM users WHERE id=$1', [payload.sub]);
    if (!user || user.is_banned) return next(new Error('unauthorized'));
    socket.data.user = user; next();
  } catch { next(new Error('unauthorized')); }
});
io.on('connection', async (socket) => {
  const user = socket.data.user;
  socket.join(`user:${user.id}`);
  onlineUsers.set(user.id, (onlineUsers.get(user.id) || 0) + 1);
  await q('UPDATE users SET last_seen_at=NOW() WHERE id=$1', [user.id]);
  io.emit('presence', { userId: user.id, online: true, lastSeenAt: nowIso() });
  socket.on('typing', async ({ conversationId, isTyping }) => {
    if (!conversationId || !(await isMember(conversationId, user.id))) return;
    for (const memberId of await memberIds(conversationId))
      if (memberId !== user.id) io.to(`user:${memberId}`).emit('typing', { conversationId, userId: user.id, isTyping: !!isTyping });
  });
  socket.on('disconnect', async () => {
    const nextCount = (onlineUsers.get(user.id) || 1) - 1;
    if (nextCount <= 0) {
      onlineUsers.delete(user.id);
      await q('UPDATE users SET last_seen_at=NOW() WHERE id=$1', [user.id]);
      io.emit('presence', { userId: user.id, online: false, lastSeenAt: nowIso() });
    } else onlineUsers.set(user.id, nextCount);
  });
});

// ---------- ارائه رابط کاربری ----------
const dist = path.join(root, 'client', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next();
    res.sendFile(path.join(dist, 'index.html'));
  });
}
app.use((req, res) => err(res, 404, 'صفحه پیدا نشد.'));
app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') return err(res, 400, 'حجم فایل نباید بیشتر از ۲۵ مگابایت باشد.');
  if (error) return err(res, 400, error.message || 'درخواست معتبر نیست.');
  next();
});
server.listen(PORT, () => console.log(`MOBIN CHAT روی درگاه ${PORT} اجرا شد: ${APP_URL}`));
