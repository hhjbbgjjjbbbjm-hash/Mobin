// تست یکپارچه MOBIN CHAT — سرور را روی درگاه جدا با دادهٔ موقت بالا می‌آورد.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';

const PORT = 4599;
const BASE = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mobin-chat-test-'));
const server = spawn('node', ['server/index.js'], {
  cwd: path.resolve(import.meta.dirname, '..'),
  env: { ...process.env, PORT: String(PORT), DATA_DIR: path.join(tmp, 'data'), UPLOAD_DIR: path.join(tmp, 'uploads'), JWT_SECRET: 'test-secret', ADMIN_USERNAMES: 'mobin' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let failures = 0;
const check = (name, cond) => { console.log(`${cond ? '✅' : '❌'} ${name}`); if (!cond) failures++; };
async function call(method, url, token, body, isForm = false) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { await fetch(BASE + '/api/auth/me'); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error('سرور بالا نیامد');
}

try {
  await waitServer();
  // ثبت‌نام و ورود
  const a = await call('POST', '/api/auth/register', null, { displayName: 'مبین', username: 'mobin', email: 'mobin@test.ir', password: 'secret1' });
  check('ثبت‌نام کاربر اول', a.status === 201 && !!a.data.token);
  check('کاربر اول مدیر است', a.data.user.role === 'admin');
  const dup = await call('POST', '/api/auth/register', null, { displayName: 'تکراری', username: 'mobin', email: 'x@test.ir', password: 'secret1' });
  check('جلوگیری از ثبت‌نام تکراری', dup.status === 409);
  const b = await call('POST', '/api/auth/register', null, { displayName: 'سارا', username: 'sara', email: 'sara@test.ir', password: 'secret2' });
  const c = await call('POST', '/api/auth/register', null, { displayName: 'رضا', username: 'reza', email: 'reza@test.ir', password: 'secret3' });
  check('ثبت‌نام کاربران دیگر', b.status === 201 && c.status === 201);
  const login = await call('POST', '/api/auth/login', null, { login: 'sara', password: 'secret2' });
  check('ورود', login.status === 200 && !!login.data.token);
  const badLogin = await call('POST', '/api/auth/login', null, { login: 'sara', password: 'wrong' });
  check('رد ورود با رمز اشتباه', badLogin.status === 401);
  const [ta, tb, tc] = [a.data.token, b.data.token, c.data.token];

  // ویرایش پروفایل
  const prof = await call('PUT', '/api/profile', tb, { displayName: 'سارا محمدی', bio: 'سلام!' });
  check('ویرایش پروفایل', prof.status === 200 && prof.data.user.bio === 'سلام!');

  // جستجو و گفتگوی خصوصی
  const search = await call('GET', '/api/users/search?q=sara', ta);
  check('جستجوی کاربر', search.data.users?.length === 1);
  const conv = await call('POST', '/api/conversations/private', ta, { userId: b.data.user.id });
  check('ساخت گفتگوی خصوصی', conv.status === 201);
  const convId = conv.data.conversation.id;

  // بلادرنگ: سارا وصل می‌شود و پیام مبین را فوری می‌گیرد
  const socket = io(BASE, { auth: { token: tb } });
  const realtime = new Promise((resolve) => socket.on('message:new', resolve));
  await new Promise((resolve) => socket.on('connect', resolve));
  const fd = new FormData(); fd.append('body', 'سلام سارا!');
  const msg = await call('POST', `/api/conversations/${convId}/messages`, ta, fd, true);
  check('ارسال پیام متنی', msg.status === 201);
  const live = await Promise.race([realtime, new Promise((r) => setTimeout(() => r(null), 4000))]);
  check('تحویل بلادرنگ پیام', live?.body === 'سلام سارا!');
  socket.disconnect();

  // ویرایش، واکنش، پاسخ، فوروارد، حذف
  const edited = await call('PUT', `/api/messages/${msg.data.message.id}`, ta, { body: 'سلام سارا، چطوری؟' });
  check('ویرایش پیام', edited.data.message.body.includes('چطوری'));
  const react = await call('POST', `/api/messages/${msg.data.message.id}/react`, tb, { emoji: '❤️' });
  check('واکنش ایموجی', react.data.message.reactions.length === 1);
  const fd2 = new FormData(); fd2.append('body', 'خوبم ممنون'); fd2.append('replyToId', msg.data.message.id);
  const reply = await call('POST', `/api/conversations/${convId}/messages`, tb, fd2, true);
  check('پاسخ به پیام', reply.data.message.replyTo?.id === msg.data.message.id);
  const conv2 = await call('POST', '/api/conversations/private', ta, { userId: c.data.user.id });
  const fwd = await call('POST', `/api/messages/${msg.data.message.id}/forward`, ta, { conversationId: conv2.data.conversation.id });
  check('فوروارد پیام', fwd.status === 201 && fwd.data.message.forwarded === true);
  const delMsg = await call('DELETE', `/api/messages/${reply.data.message.id}`, tb);
  check('حذف پیام', delMsg.data.message.isDeleted === true);

  // بارگذاری فایل
  const fd3 = new FormData(); fd3.append('body', ''); fd3.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
  const fileMsg = await call('POST', `/api/conversations/${convId}/messages`, ta, fd3, true);
  check('ارسال فایل', fileMsg.status === 201 && fileMsg.data.message.kind === 'file' && !!fileMsg.data.message.fileUrl);

  // خوانده‌شدن و جستجوی پیام
  await call('POST', `/api/conversations/${convId}/read`, tb);
  const msgs = await call('GET', `/api/conversations/${convId}/messages`, ta);
  check('وضعیت خوانده‌شدن', msgs.data.messages.some((m) => m.readBy.includes(b.data.user.id)));
  const found = await call('GET', `/api/conversations/${convId}/messages?q=${encodeURIComponent('چطوری')}`, ta);
  check('جستجوی پیام‌ها', found.data.messages.length >= 1);

  // گروه
  const gfd = new FormData(); gfd.append('name', 'دوستان'); gfd.append('description', 'گروه تست');
  gfd.append('memberIds', JSON.stringify([b.data.user.id]));
  const group = await call('POST', '/api/groups', ta, gfd, true);
  check('ساخت گروه', group.status === 201);
  const gid = group.data.conversation.id;
  const gfd2 = new FormData(); gfd2.append('body', 'سلام گروه!');
  const gmsg = await call('POST', `/api/conversations/${gid}/messages`, tb, gfd2, true);
  check('پیام گروهی', gmsg.status === 201);
  const join = await call('POST', `/api/groups/join/${group.data.conversation.inviteCode}`, tc);
  check('پیوستن با لینک دعوت', join.status === 200);
  const members = await call('GET', `/api/groups/${gid}/members`, ta);
  check('فهرست اعضای گروه', members.data.members.length === 3);

  // اعلان‌ها
  const notifs = await call('GET', '/api/notifications', tb);
  check('اعلان پیام جدید', notifs.data.notifications.length >= 1);

  // مخاطبین، مسدودی، گزارش
  const contact = await call('POST', `/api/contacts/${b.data.user.id}`, ta);
  check('افزودن مخاطب', contact.status === 200);
  const report = await call('POST', '/api/reports', tb, { reportedUserId: c.data.user.id, reason: 'رفتار نامناسب' });
  check('ثبت گزارش', report.status === 201);
  await call('POST', `/api/users/${c.data.user.id}/block`, tb);
  const blockedChat = await call('POST', '/api/conversations/private', tc, { userId: b.data.user.id });
  check('جلوگیری از گفتگو با کاربر مسدودکننده', blockedChat.status === 403);
  await call('DELETE', `/api/users/${c.data.user.id}/block`, tb);

  // پنل مدیریت
  const stats = await call('GET', '/api/admin/stats', ta);
  check('آمار پنل مدیریت', stats.status === 200 && stats.data.stats.users === 3);
  const denied = await call('GET', '/api/admin/stats', tb);
  check('منع دسترسی غیرمدیر به پنل', denied.status === 403);
  const ban = await call('POST', `/api/admin/users/${c.data.user.id}/ban`, ta);
  check('مسدودسازی توسط مدیر', ban.status === 200);
  const bannedLogin = await call('POST', '/api/auth/login', null, { login: 'reza', password: 'secret3' });
  check('منع ورود کاربر مسدود', bannedLogin.status === 403);
  await call('POST', `/api/admin/users/${c.data.user.id}/unban`, ta);
  const reports = await call('GET', '/api/admin/reports', ta);
  check('مشاهده گزارش‌ها در پنل', reports.data.reports.length === 1);

  // تغییر و بازیابی رمز
  const change = await call('POST', '/api/auth/change-password', tb, { currentPassword: 'secret2', newPassword: 'secret22' });
  check('تغییر رمز عبور', change.status === 200);
  const forgot = await call('POST', '/api/auth/forgot-password', null, { email: 'sara@test.ir' });
  check('درخواست بازیابی رمز', forgot.status === 200 && !!forgot.data.devResetUrl);
  const resetToken = new URL(forgot.data.devResetUrl).searchParams.get('reset');
  const reset = await call('POST', '/api/auth/reset-password', null, { token: resetToken, newPassword: 'newpass1' });
  check('بازیابی رمز عبور', reset.status === 200);
  const relogin = await call('POST', '/api/auth/login', null, { login: 'sara', password: 'newpass1' });
  check('ورود با رمز جدید', relogin.status === 200);

  console.log(failures ? `\n${failures} تست ناموفق بود.` : '\nهمهٔ تست‌ها موفق بودند. 🎉');
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
