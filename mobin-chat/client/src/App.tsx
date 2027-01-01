import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { io, Socket } from 'socket.io-client';
import {
  MessageCircle, Search, Users, UsersRound, Bell, Settings, UserRound, ShieldCheck, Send, Paperclip, Mic, Square,
  Smile, Reply, Forward, Pencil, Trash2, Flag, Check, CheckCheck, ArrowRight, Plus, LogOut, Camera, Lock, Eye,
  Ban, Volume2, Moon, Sun, X, Download, Link2, UserPlus, Crown, Info, CircleAlert, Home, Phone,
} from 'lucide-react';

type PublicUser = { id: string; username: string; displayName: string; bio: string; avatarUrl: string; role: string; isBanned: boolean; online: boolean; lastSeenAt: string | null; createdAt: string; isBlockedByMe?: boolean; isContact?: boolean; groupRole?: string };
type Me = PublicUser & { email: string; privacy: { showOnline: boolean; showLastSeen: boolean }; settings: { notifications: boolean; sound: boolean; theme: string } };
type Message = { id: string; conversationId: string; senderId: string; sender: PublicUser | null; kind: string; body: string; fileUrl: string; fileName: string; fileSize: number; mimeType: string; replyTo: { id: string; body: string; kind: string; senderName: string } | null; forwarded: boolean; editedAt: string | null; isDeleted: boolean; createdAt: string; reactions: { emoji: string; userId: string }[]; readBy: string[] };
type Conversation = { id: string; type: 'private' | 'group'; title: string; avatarUrl: string; description: string; inviteCode: string | null; permissions: { onlyAdminsCanSend: boolean }; createdBy: string; createdAt: string; other: PublicUser | null; myRole: string | null; memberCount: number; lastMessage: Message | null; unreadCount: number };
type Notif = { id: string; type: string; title: string; body: string; data: any; isRead: boolean; createdAt: string };
type View = 'chats' | 'search' | 'contacts' | 'groups' | 'notifications' | 'settings' | 'profile' | 'admin';

const faNum = (v: number | string) => String(v).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]);
const faTime = (iso: string) => new Intl.DateTimeFormat('fa-IR', { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const faDate = (iso: string) => new Intl.DateTimeFormat('fa-IR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso));
const faShortDate = (iso: string) => {
  const d = new Date(iso); const today = new Date();
  if (d.toDateString() === today.toDateString()) return faTime(iso);
  return new Intl.DateTimeFormat('fa-IR', { day: 'numeric', month: 'short' }).format(d);
};
const lastSeenText = (u: PublicUser | null) => {
  if (!u) return '';
  if (u.online) return 'آنلاین';
  if (!u.lastSeenAt) return 'آفلاین';
  return `آخرین بازدید ${faShortDate(u.lastSeenAt)} ساعت ${faTime(u.lastSeenAt)}`;
};
const previewText = (m: Message | null) => {
  if (!m) return 'هنوز پیامی نیست';
  if (m.isDeleted) return 'پیام حذف شده است.';
  if (m.kind === 'image') return '📷 عکس';
  if (m.kind === 'video') return '🎬 ویدیو';
  if (m.kind === 'voice') return '🎙 پیام صوتی';
  if (m.kind === 'file') return `📎 ${m.fileName || 'فایل'}`;
  return m.body;
};
let token = localStorage.getItem('mobinchat_token') || '';
async function api(path: string, options: RequestInit = {}): Promise<any> {
  const headers: any = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'خطایی رخ داد. دوباره تلاش کنید.');
  return data;
}
const post = (path: string, body: any = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });
const put = (path: string, body: any = {}) => api(path, { method: 'PUT', body: JSON.stringify(body) });
const del = (path: string) => api(path, { method: 'DELETE' });

function Avatar({ name, url, online, size = 48 }: { name: string; url?: string; online?: boolean; size?: number }) {
  return (
    <div className="avatar" style={{ width: size, height: size, fontSize: size * 0.38 }}>
      {url ? <img src={url} alt={name} /> : (name || '؟').trim().charAt(0)}
      {online && <span className="dot" />}
    </div>
  );
}
function Switch({ on, onClick }: { on: boolean; onClick: () => void }) {
  return <button type="button" aria-label="تغییر وضعیت" className={`switch ${on ? 'on' : ''}`} onClick={onClick} />;
}
function beep() {
  try {
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
    const osc = ctx.createOscillator(); const gain = ctx.createGain();
    osc.frequency.value = 880; gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain).connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 0.35);
  } catch { /* صدا در دسترس نیست */ }
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>('chats');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [notifications, setNotifications] = useState<Notif[]>([]);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);
  const [typingUsers, setTypingUsers] = useState<Record<string, boolean>>({});
  const [profileUser, setProfileUser] = useState<PublicUser | null>(null);
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showGroupInfo, setShowGroupInfo] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;
  const meRef = useRef<Me | null>(null); meRef.current = me;

  const showToast = useCallback((text: string, error = false) => {
    setToast({ text, error }); setTimeout(() => setToast(null), 3600);
  }, []);
  const active = conversations.find((c) => c.id === activeId) || null;
  const unreadTotal = conversations.reduce((s, c) => s + c.unreadCount, 0);
  const unreadNotifs = notifications.filter((n) => !n.isRead).length;

  const loadConversations = useCallback(async () => {
    try { const d = await api('/api/conversations'); setConversations(d.conversations); } catch { /* نادیده */ }
  }, []);
  const loadNotifications = useCallback(async () => {
    try { const d = await api('/api/notifications'); setNotifications(d.notifications); } catch { /* نادیده */ }
  }, []);
  const openConversation = useCallback(async (id: string) => {
    setActiveId(id); setView('chats');
    try {
      const d = await api(`/api/conversations/${id}/messages`);
      setMessages(d.messages);
      await post(`/api/conversations/${id}/read`);
      setConversations((prev) => prev.map((c) => c.id === id ? { ...c, unreadCount: 0 } : c));
    } catch (e: any) { showToast(e.message, true); }
  }, [showToast]);

  useEffect(() => {
    (async () => {
      if (token) {
        try { const d = await api('/api/auth/me'); setMe(d.user); } catch { token = ''; localStorage.removeItem('mobinchat_token'); }
      }
      setLoading(false);
    })();
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('light', me?.settings?.theme === 'light');
    document.body.classList.toggle('light', me?.settings?.theme === 'light');
  }, [me?.settings?.theme]);

  useEffect(() => {
    if (!me) return;
    loadConversations(); loadNotifications();
    const invite = new URLSearchParams(location.search).get('invite');
    if (invite) {
      post(`/api/groups/join/${invite}`).then(async (d) => {
        showToast(d.message); await loadConversations(); openConversation(d.conversation.id);
        history.replaceState(null, '', location.pathname);
      }).catch((e) => showToast(e.message, true));
    }
    const socket = io({ auth: { token } });
    socketRef.current = socket;
    socket.on('message:new', (m: Message) => {
      if (m.conversationId === activeIdRef.current) {
        setMessages((prev) => prev.some((x) => x.id === m.id) ? prev : [...prev, m]);
        post(`/api/conversations/${m.conversationId}/read`).catch(() => {});
      } else if (m.senderId !== meRef.current?.id && meRef.current?.settings.notifications) {
        if (meRef.current.settings.sound) beep();
        showToast(`پیام جدید از ${m.sender?.displayName || 'کاربر'}`);
      }
      loadConversations();
    });
    socket.on('message:updated', (m: Message) => {
      setMessages((prev) => prev.map((x) => x.id === m.id ? m : x));
      loadConversations();
    });
    socket.on('typing', ({ conversationId, userId, isTyping }: any) => {
      if (conversationId === activeIdRef.current) setTypingUsers((p) => ({ ...p, [userId]: isTyping }));
    });
    socket.on('presence', ({ userId, online, lastSeenAt }: any) => {
      setConversations((prev) => prev.map((c) => c.other?.id === userId ? { ...c, other: { ...(c.other as PublicUser), online, lastSeenAt } } : c));
    });
    socket.on('notification', (n: Notif) => { setNotifications((p) => [n, ...p]); loadConversations(); });
    socket.on('conversation:read', ({ conversationId, userId }: any) => {
      if (conversationId === activeIdRef.current && userId !== meRef.current?.id)
        setMessages((prev) => prev.map((m) => m.readBy.includes(userId) ? m : { ...m, readBy: [...m.readBy, userId] }));
    });
    socket.on('account:banned', () => { showToast('حساب شما مسدود شده است.', true); logout(); });
    return () => { socket.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.id]);

  const logout = async () => {
    try { await post('/api/auth/logout'); } catch { /* نادیده */ }
    token = ''; localStorage.removeItem('mobinchat_token');
    setMe(null); setActiveId(null); setConversations([]); setMessages([]);
  };
  const startChat = async (userId: string) => {
    try {
      const d = await post('/api/conversations/private', { userId });
      await loadConversations(); openConversation(d.conversation.id);
    } catch (e: any) { showToast(e.message, true); }
  };

  if (loading) return (
    <div className="h-full flex flex-col items-center justify-center gap-5">
      <div className="spinner" /><p className="font-bold">در حال بارگذاری مبین چت…</p>
    </div>
  );
  if (!me) return <AuthScreen onDone={(user: Me, t: string) => { token = t; localStorage.setItem('mobinchat_token', t); setMe(user); }} showToast={showToast} toast={toast} />;

  const nav: { key: View; label: string; icon: any; badge?: number }[] = [
    { key: 'chats', label: 'پیام‌ها', icon: MessageCircle, badge: unreadTotal },
    { key: 'search', label: 'جستجو', icon: Search },
    { key: 'contacts', label: 'مخاطبین', icon: Users },
    { key: 'groups', label: 'گروه‌ها', icon: UsersRound },
    { key: 'notifications', label: 'اعلان‌ها', icon: Bell, badge: unreadNotifs },
    { key: 'settings', label: 'تنظیمات', icon: Settings },
    { key: 'profile', label: 'پروفایل من', icon: UserRound },
    ...(me.role === 'admin' ? [{ key: 'admin' as View, label: 'مدیریت', icon: ShieldCheck }] : []),
  ];

  return (
    <div className="h-full flex max-w-[1400px] mx-auto w-full">
      {/* نوار کناری در دسکتاپ */}
      <aside className="hidden md:flex flex-col w-[300px] flex-none border-l border-[var(--border)] glass m-3 rounded-3xl overflow-hidden">
        <div className="p-4 flex items-center gap-3">
          <div className="avatar" style={{ background: 'linear-gradient(135deg,#ec4899,#8b5cf6,#38bdf8)' }}>م</div>
          <div>
            <h1 className="font-black text-lg leading-6">مبین چت</h1>
            <p className="text-xs text-[var(--muted)]">{me.displayName} · @{me.username}</p>
          </div>
        </div>
        <nav className="flex flex-wrap gap-1 px-3 pb-2">
          {nav.map((n) => (
            <button key={n.key} className={`nav-item ${view === n.key ? 'active' : ''}`} style={{ flex: '1 1 30%' }}
              onClick={() => { setView(n.key); if (n.key !== 'chats') setActiveId(null); }}>
              <n.icon size={20} />{n.label}
              {!!n.badge && <span className="badge" style={{ position: 'absolute', top: 2, insetInlineEnd: 6 }}>{faNum(n.badge)}</span>}
            </button>
          ))}
        </nav>
        <div className="flex-1 overflow-y-auto px-2 pb-3">
          <ConversationList conversations={conversations} activeId={activeId} onOpen={openConversation} me={me} />
        </div>
      </aside>

      {/* بخش اصلی */}
      <main className="flex-1 flex flex-col min-w-0 relative">
        {active && view === 'chats' ? (
          <ChatWindow key={active.id} me={me} conv={active} messages={messages} setMessages={setMessages}
            typing={Object.entries(typingUsers).some(([, v]) => v)}
            socket={socketRef.current} showToast={showToast}
            onBack={() => setActiveId(null)} onRefresh={loadConversations}
            onShowProfile={(u: PublicUser) => setProfileUser(u)} onGroupInfo={() => setShowGroupInfo(true)}
            conversations={conversations} />
        ) : (
          <div className="flex-1 overflow-y-auto pb-24 md:pb-6">
            <header className="md:hidden p-4 flex items-center gap-3 sticky top-0 z-20" style={{ background: 'linear-gradient(180deg, var(--bg2), transparent)' }}>
              <div className="avatar" style={{ background: 'linear-gradient(135deg,#ec4899,#8b5cf6,#38bdf8)' }}>م</div>
              <div className="flex-1">
                <h1 className="font-black text-lg leading-6">مبین چت</h1>
                <p className="text-xs text-[var(--muted)]">{me.displayName} · آنلاین</p>
              </div>
              <button className="icon-btn" aria-label="ساخت گروه" onClick={() => setShowCreateGroup(true)}><Plus /></button>
            </header>
            <div className="px-4 max-w-3xl mx-auto w-full">
              {view === 'chats' && (
                <>
                  <div className="flex items-center justify-between py-3">
                    <h2 className="font-black text-xl">پیام‌ها</h2>
                    <button className="btn" onClick={() => setShowCreateGroup(true)}><UsersRound size={17} /> ساخت گروه</button>
                  </div>
                  <div className="md:hidden"><ConversationList conversations={conversations} activeId={activeId} onOpen={openConversation} me={me} /></div>
                  <div className="hidden md:block glass rounded-3xl p-8 text-center mt-6">
                    <MessageCircle size={52} className="mx-auto text-[var(--purple)]" />
                    <h3 className="font-black text-lg mt-3">یک گفتگو را انتخاب کنید</h3>
                    <p className="text-[var(--muted)] text-sm mt-1">از فهرست سمت راست یک گفتگو باز کنید یا با جستجو، کاربر جدیدی پیدا کنید.</p>
                    <button className="btn mt-4" onClick={() => setView('search')}><Search size={17} /> جستجوی کاربران</button>
                  </div>
                </>
              )}
              {view === 'search' && <SearchView me={me} onChat={startChat} onProfile={setProfileUser} showToast={showToast} />}
              {view === 'contacts' && <ContactsView onChat={startChat} onProfile={setProfileUser} showToast={showToast} goSearch={() => setView('search')} />}
              {view === 'groups' && <GroupsView conversations={conversations.filter((c) => c.type === 'group')} onOpen={openConversation} onCreate={() => setShowCreateGroup(true)} showToast={showToast} onRefresh={loadConversations} />}
              {view === 'notifications' && <NotificationsView notifications={notifications} onOpen={async (n: Notif) => { await post('/api/notifications/read-all'); loadNotifications(); if (n.data?.conversationId) openConversation(n.data.conversationId); }} onReadAll={async () => { await post('/api/notifications/read-all'); loadNotifications(); }} />}
              {view === 'settings' && <SettingsView me={me} setMe={setMe} showToast={showToast} onLogout={logout} onProfile={setProfileUser} />}
              {view === 'profile' && <ProfileView user={me} me={me} onChat={startChat} showToast={showToast} goSettings={() => setView('settings')} />}
              {view === 'admin' && me.role === 'admin' && <AdminView me={me} showToast={showToast} onRefresh={loadConversations} />}
            </div>
          </div>
        )}
        {/* ناوبری موبایل */}
        {!active && (
          <nav className="md:hidden fixed bottom-3 inset-x-3 z-30 glass rounded-3xl flex p-1.5" style={{ background: 'var(--bg2)' }}>
            {nav.slice(0, 5).map((n) => (
              <button key={n.key} className={`nav-item ${view === n.key ? 'active' : ''}`} onClick={() => setView(n.key)}>
                <n.icon size={20} />{n.label}
                {!!n.badge && <span className="badge" style={{ position: 'absolute', top: 0, insetInlineEnd: 8 }}>{faNum(n.badge)}</span>}
              </button>
            ))}
            <button className={`nav-item ${['settings', 'profile', 'admin'].includes(view) ? 'active' : ''}`} onClick={() => setView('settings')}>
              <Settings size={20} />تنظیمات
            </button>
          </nav>
        )}
      </main>

      <AnimatePresence>
        {toast && <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className={`toast ${toast.error ? 'error' : ''}`}>{toast.text}</motion.div>}
      </AnimatePresence>
      {profileUser && (
        <Modal title="پروفایل کاربر" onClose={() => setProfileUser(null)}>
          <ProfileView user={profileUser} me={me} onChat={(id: string) => { setProfileUser(null); startChat(id); }} showToast={showToast} compact />
        </Modal>
      )}
      {showCreateGroup && <CreateGroupModal onClose={() => setShowCreateGroup(false)} showToast={showToast} onCreated={async (c: Conversation) => { setShowCreateGroup(false); await loadConversations(); openConversation(c.id); }} />}
      {showGroupInfo && active?.type === 'group' && (
        <GroupInfoModal conv={active} me={me} onClose={() => setShowGroupInfo(false)} showToast={showToast}
          onRefresh={loadConversations} onLeft={() => { setShowGroupInfo(false); setActiveId(null); loadConversations(); }}
          onProfile={setProfileUser} />
      )}
    </div>
  );
}

function Modal({ title, onClose, children }: any) {
  return (
    <div className="modal-back" onClick={onClose}>
      <motion.div initial={{ opacity: 0, scale: .96, y: 14 }} animate={{ opacity: 1, scale: 1, y: 0 }} className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-black text-lg">{title}</h3>
          <button className="icon-btn" aria-label="بستن" onClick={onClose}><X /></button>
        </div>
        {children}
      </motion.div>
    </div>
  );
}

function ConversationList({ conversations, activeId, onOpen, me }: any) {
  const [q, setQ] = useState('');
  const filtered = conversations.filter((c: Conversation) => c.title.includes(q) || c.other?.username.includes(q.toLowerCase()));
  if (!conversations.length) return (
    <div className="text-center py-10 px-4">
      <MessageCircle size={44} className="mx-auto text-[var(--muted)]" />
      <p className="font-bold mt-3">هنوز گفتگویی ندارید</p>
      <p className="text-sm text-[var(--muted)] mt-1">از بخش جستجو یک کاربر پیدا کنید و پیام بفرستید.</p>
    </div>
  );
  return (
    <div>
      <div className="relative mb-2 px-1">
        <Search size={17} className="absolute top-3.5 start-4 text-[var(--muted)]" />
        <input className="input" style={{ paddingInlineStart: 40 }} placeholder="جستجو در گفتگوها…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {filtered.map((c: Conversation) => (
        <button key={c.id} className={`row-item ${activeId === c.id ? 'active' : ''}`} onClick={() => onOpen(c.id)}>
          <Avatar name={c.title} url={c.avatarUrl} online={c.type === 'private' && c.other?.online} />
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-2">
              <b className="truncate">{c.title}</b>
              {c.type === 'group' && <UsersRound size={14} className="text-[var(--muted)] flex-none" />}
            </span>
            <span className="block truncate text-[13px] text-[var(--muted)]">
              {c.lastMessage?.senderId === me.id ? 'شما: ' : c.type === 'group' && c.lastMessage ? `${c.lastMessage.sender?.displayName || ''}: ` : ''}
              {previewText(c.lastMessage)}
            </span>
          </span>
          <span className="text-end flex-none">
            <span className="block text-[11px] text-[var(--muted)]">{c.lastMessage ? faShortDate(c.lastMessage.createdAt) : ''}</span>
            {c.unreadCount > 0 && <span className="badge mt-1">{faNum(c.unreadCount)}</span>}
          </span>
        </button>
      ))}
      {!filtered.length && <p className="text-center text-[var(--muted)] py-6 text-sm">گفتگویی پیدا نشد.</p>}
    </div>
  );
}

function AuthScreen({ onDone, showToast, toast }: any) {
  const resetToken = new URLSearchParams(location.search).get('reset');
  const [mode, setMode] = useState<'login' | 'register' | 'forgot' | 'reset'>(resetToken ? 'reset' : 'login');
  const [form, setForm] = useState({ displayName: '', username: '', email: '', login: '', password: '', newPassword: '' });
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: any) => setForm({ ...form, [k]: e.target.value });
  const submit = async (e: any) => {
    e.preventDefault(); setBusy(true);
    try {
      if (mode === 'register') {
        const d = await post('/api/auth/register', form); showToast('حساب شما ساخته شد. خوش آمدید!'); onDone(d.user, d.token);
      } else if (mode === 'login') {
        const d = await post('/api/auth/login', { login: form.login, password: form.password }); showToast('خوش برگشتید!'); onDone(d.user, d.token);
      } else if (mode === 'forgot') {
        const d = await post('/api/auth/forgot-password', { email: form.email });
        showToast(d.message);
        if (d.devResetUrl) { location.href = d.devResetUrl; return; }
        setMode('login');
      } else {
        const d = await post('/api/auth/reset-password', { token: resetToken, newPassword: form.newPassword });
        showToast(d.message); history.replaceState(null, '', location.pathname); setMode('login');
      }
    } catch (err: any) { showToast(err.message, true); } finally { setBusy(false); }
  };
  const titles = { login: 'ورود به مبین چت', register: 'ساخت حساب جدید', forgot: 'فراموشی رمز عبور', reset: 'تعیین رمز عبور جدید' };
  return (
    <div className="h-full overflow-y-auto flex items-center justify-center p-4">
      <motion.div initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} className="glass rounded-[28px] p-7 w-full max-w-md" style={{ background: 'var(--panel)' }}>
        <div className="text-center mb-6">
          <div className="avatar mx-auto" style={{ width: 76, height: 76, fontSize: 34, background: 'linear-gradient(135deg,#ec4899,#8b5cf6,#38bdf8)', boxShadow: '0 18px 44px rgba(139,92,246,.5)' }}>م</div>
          <h1 className="font-black text-2xl mt-4">مبین چت</h1>
          <p className="text-[var(--muted)] text-sm mt-1">پیام‌رسان فارسی، سریع و امن</p>
          <h2 className="font-extrabold mt-5">{titles[mode]}</h2>
        </div>
        <form onSubmit={submit} className="space-y-4">
          {mode === 'register' && <>
            <div><label className="lbl">نام نمایشی</label><input className="input" placeholder="مثلاً مبین نصیری" value={form.displayName} onChange={set('displayName')} required /></div>
            <div><label className="lbl">نام کاربری</label><input className="input" dir="ltr" style={{ textAlign: 'left' }} placeholder="نام کاربری خود را بنویسید" value={form.username} onChange={set('username')} required /></div>
            <div><label className="lbl">ایمیل</label><input className="input" type="email" dir="ltr" style={{ textAlign: 'left' }} placeholder="ایمیل خود را بنویسید" value={form.email} onChange={set('email')} required /></div>
          </>}
          {mode === 'login' && <div><label className="lbl">نام کاربری یا ایمیل</label><input className="input" dir="ltr" style={{ textAlign: 'left' }} placeholder="نام کاربری خود را بنویسید" value={form.login} onChange={set('login')} required /></div>}
          {mode === 'forgot' && <div><label className="lbl">ایمیل حساب</label><input className="input" type="email" dir="ltr" style={{ textAlign: 'left' }} placeholder="ایمیل خود را بنویسید" value={form.email} onChange={set('email')} required /></div>}
          {(mode === 'login' || mode === 'register') && <div><label className="lbl">رمز عبور</label><input className="input" type="password" placeholder="رمز عبور خود را وارد کنید" value={form.password} onChange={set('password')} required /></div>}
          {mode === 'reset' && <div><label className="lbl">رمز عبور جدید</label><input className="input" type="password" placeholder="دست‌کم ۶ نویسه" value={form.newPassword} onChange={set('newPassword')} required /></div>}
          <button className="btn w-full" disabled={busy}>
            {busy ? 'در حال انجام…' : mode === 'login' ? 'ورود' : mode === 'register' ? 'ثبت‌نام' : mode === 'forgot' ? 'ارسال لینک بازیابی' : 'ذخیره رمز جدید'}
          </button>
        </form>
        <div className="flex items-center justify-between mt-5 text-sm font-bold">
          {mode !== 'register'
            ? <button className="text-[var(--blue)]" onClick={() => setMode('register')}>حساب ندارید؟ ثبت‌نام کنید</button>
            : <button className="text-[var(--blue)]" onClick={() => setMode('login')}>حساب دارید؟ وارد شوید</button>}
          {mode === 'login' && <button className="text-[var(--muted)]" onClick={() => setMode('forgot')}>رمز را فراموش کردم</button>}
        </div>
      </motion.div>
      <AnimatePresence>{toast && <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className={`toast ${toast.error ? 'error' : ''}`}>{toast.text}</motion.div>}</AnimatePresence>
    </div>
  );
}

function UserRow({ user, onChat, onProfile, action }: any) {
  return (
    <div className="row-item">
      <button onClick={() => onProfile(user)} aria-label="مشاهده پروفایل"><Avatar name={user.displayName} url={user.avatarUrl} online={user.online} /></button>
      <div className="flex-1 min-w-0">
        <b className="block truncate">{user.displayName}</b>
        <span className="text-[13px] text-[var(--muted)]">@{user.username} · {user.online ? 'آنلاین' : 'آفلاین'}</span>
      </div>
      {action}
      <button className="btn" style={{ padding: '9px 14px' }} onClick={() => onChat(user.id)}><Send size={15} /> ارسال پیام</button>
    </div>
  );
}
function SearchView({ me, onChat, onProfile, showToast }: any) {
  const [q, setQ] = useState(''); const [users, setUsers] = useState<PublicUser[]>([]); const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!q.trim()) { setUsers([]); return; }
    const t = setTimeout(async () => {
      setBusy(true);
      try { const d = await api(`/api/users/search?q=${encodeURIComponent(q)}`); setUsers(d.users); }
      catch (e: any) { showToast(e.message, true); } finally { setBusy(false); }
    }, 350);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <div className="py-3">
      <h2 className="font-black text-xl mb-4">جستجوی کاربران</h2>
      <div className="relative">
        <Search size={18} className="absolute top-3.5 start-4 text-[var(--muted)]" />
        <input className="input" style={{ paddingInlineStart: 42 }} placeholder="نام کاربری یا نام نمایشی را بنویسید…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      </div>
      <div className="mt-4 space-y-1">
        {busy && <p className="text-center text-[var(--muted)] py-6">در حال جستجو…</p>}
        {!busy && q && !users.length && <p className="text-center text-[var(--muted)] py-6">کاربری با این مشخصات پیدا نشد.</p>}
        {!q && <p className="text-center text-[var(--muted)] py-6">برای پیدا کردن دوستانتان، نام آن‌ها را جستجو کنید.</p>}
        {users.map((u) => (
          <UserRow key={u.id} user={u} onChat={onChat} onProfile={onProfile}
            action={<button className="icon-btn" title="افزودن به مخاطبین" aria-label="افزودن به مخاطبین" onClick={async () => { try { const d = await post(`/api/contacts/${u.id}`); showToast(d.message); } catch (e: any) { showToast(e.message, true); } }}><UserPlus size={19} /></button>} />
        ))}
      </div>
    </div>
  );
}
function ContactsView({ onChat, onProfile, showToast, goSearch }: any) {
  const [contacts, setContacts] = useState<PublicUser[]>([]);
  const load = () => api('/api/contacts').then((d) => setContacts(d.contacts)).catch((e) => showToast(e.message, true));
  useEffect(() => { load(); }, []);
  return (
    <div className="py-3">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-black text-xl">مخاطبین</h2>
        <button className="btn" onClick={goSearch}><UserPlus size={16} /> افزودن مخاطب</button>
      </div>
      {!contacts.length && <div className="glass rounded-3xl p-8 text-center"><Users size={44} className="mx-auto text-[var(--muted)]" /><p className="font-bold mt-3">هنوز مخاطبی ندارید</p><p className="text-sm text-[var(--muted)] mt-1">از بخش جستجو، کاربران را به مخاطبین اضافه کنید.</p></div>}
      {contacts.map((u) => (
        <UserRow key={u.id} user={u} onChat={onChat} onProfile={onProfile}
          action={<button className="icon-btn" title="حذف از مخاطبین" aria-label="حذف از مخاطبین" onClick={async () => { await del(`/api/contacts/${u.id}`); showToast('از مخاطبین حذف شد.'); load(); }}><Trash2 size={18} /></button>} />
      ))}
    </div>
  );
}
function GroupsView({ conversations, onOpen, onCreate, showToast, onRefresh }: any) {
  const [link, setLink] = useState('');
  const join = async () => {
    const code = link.trim().split('invite=').pop()?.split('&')[0] || '';
    if (!code) return showToast('لینک دعوت را وارد کنید.', true);
    try { const d = await post(`/api/groups/join/${code}`); showToast(d.message); await onRefresh(); onOpen(d.conversation.id); }
    catch (e: any) { showToast(e.message, true); }
  };
  return (
    <div className="py-3">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-black text-xl">گروه‌ها</h2>
        <button className="btn" onClick={onCreate}><Plus size={16} /> ساخت گروه</button>
      </div>
      <div className="glass rounded-3xl p-4 flex gap-2 mb-4">
        <input className="input" placeholder="لینک دعوت گروه را اینجا بچسبانید…" value={link} onChange={(e) => setLink(e.target.value)} />
        <button className="btn flex-none" onClick={join}><Link2 size={16} /> پیوستن</button>
      </div>
      {!conversations.length && <div className="glass rounded-3xl p-8 text-center"><UsersRound size={44} className="mx-auto text-[var(--muted)]" /><p className="font-bold mt-3">هنوز عضو گروهی نیستید</p><p className="text-sm text-[var(--muted)] mt-1">یک گروه بسازید یا با لینک دعوت به گروهی بپیوندید.</p></div>}
      {conversations.map((c: Conversation) => (
        <button key={c.id} className="row-item" onClick={() => onOpen(c.id)}>
          <Avatar name={c.title} url={c.avatarUrl} />
          <span className="flex-1 min-w-0">
            <b className="block truncate">{c.title}</b>
            <span className="text-[13px] text-[var(--muted)]">{faNum(c.memberCount)} عضو · {previewText(c.lastMessage)}</span>
          </span>
          {c.unreadCount > 0 && <span className="badge">{faNum(c.unreadCount)}</span>}
        </button>
      ))}
    </div>
  );
}
function NotificationsView({ notifications, onOpen, onReadAll }: any) {
  return (
    <div className="py-3">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-black text-xl">اعلان‌ها</h2>
        <button className="btn btn-ghost" onClick={onReadAll}><CheckCheck size={16} /> خواندن همه</button>
      </div>
      {!notifications.length && <div className="glass rounded-3xl p-8 text-center"><Bell size={44} className="mx-auto text-[var(--muted)]" /><p className="font-bold mt-3">اعلانی ندارید</p><p className="text-sm text-[var(--muted)] mt-1">پیام‌های جدید و رویدادهای گروه اینجا نمایش داده می‌شوند.</p></div>}
      <div className="space-y-2">
        {notifications.map((n: Notif) => (
          <button key={n.id} className="row-item glass" style={{ opacity: n.isRead ? .72 : 1 }} onClick={() => onOpen(n)}>
            <span className="avatar" style={{ width: 42, height: 42 }}><Bell size={19} /></span>
            <span className="flex-1 min-w-0">
              <b className="block truncate">{n.title}</b>
              <span className="block truncate text-[13px] text-[var(--muted)]">{n.body}</span>
              <span className="text-[11px] text-[var(--muted)]">{faDate(n.createdAt)} · {faTime(n.createdAt)}</span>
            </span>
            {!n.isRead && <span className="badge">جدید</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function ChatWindow({ me, conv, messages, setMessages, typing, socket, showToast, onBack, onRefresh, onShowProfile, onGroupInfo, conversations }: any) {
  const [text, setText] = useState('');
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [forwardFor, setForwardFor] = useState<Message | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<Message[] | null>(null);
  const [recording, setRecording] = useState(false);
  const [showEmoji, setShowEmoji] = useState(false);
  const [sending, setSending] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const typingTimer = useRef<any>(null);

  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' }); }, [messages.length, typing]);
  const emitTyping = (isTyping: boolean) => socket?.emit('typing', { conversationId: conv.id, isTyping });

  const send = async (file?: File) => {
    if (sending) return;
    if (editing && !file) {
      try {
        const d = await put(`/api/messages/${editing.id}`, { body: text });
        setMessages((p: Message[]) => p.map((m) => m.id === d.message.id ? d.message : m));
        setEditing(null); setText(''); showToast('پیام ویرایش شد.');
      } catch (e: any) { showToast(e.message, true); }
      return;
    }
    if (!text.trim() && !file) return;
    setSending(true);
    try {
      const fd = new FormData();
      fd.append('body', text.trim());
      if (replyTo) fd.append('replyToId', replyTo.id);
      if (file) fd.append('file', file);
      const d = await api(`/api/conversations/${conv.id}/messages`, { method: 'POST', body: fd });
      setMessages((p: Message[]) => p.some((m) => m.id === d.message.id) ? p : [...p, d.message]);
      setText(''); setReplyTo(null); emitTyping(false); onRefresh();
    } catch (e: any) { showToast(e.message, true); } finally { setSending(false); }
  };
  const toggleRecord = async () => {
    if (recording) { recorderRef.current?.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => chunksRef.current.push(e.data);
      recorder.onstop = async () => {
        setRecording(false);
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        await send(new File([blob], 'پیام-صوتی.webm', { type: blob.type }));
      };
      recorderRef.current = recorder; recorder.start(); setRecording(true);
      showToast('در حال ضبط پیام صوتی… برای پایان دوباره بزنید.');
    } catch { showToast('دسترسی به میکروفون ممکن نشد.', true); }
  };
  const doSearch = async () => {
    if (!searchQ.trim()) { setSearchResults(null); return; }
    try { const d = await api(`/api/conversations/${conv.id}/messages?q=${encodeURIComponent(searchQ)}`); setSearchResults(d.messages); }
    catch (e: any) { showToast(e.message, true); }
  };
  const react = async (m: Message, emoji: string) => {
    try { const d = await post(`/api/messages/${m.id}/react`, { emoji }); setMessages((p: Message[]) => p.map((x) => x.id === m.id ? d.message : x)); }
    catch (e: any) { showToast(e.message, true); }
    setMenuFor(null);
  };
  const remove = async (m: Message) => {
    setMenuFor(null);
    try { const d = await del(`/api/messages/${m.id}`); setMessages((p: Message[]) => p.map((x) => x.id === m.id ? d.message : x)); showToast('پیام حذف شد.'); onRefresh(); }
    catch (e: any) { showToast(e.message, true); }
  };
  const report = async (m: Message) => {
    setMenuFor(null);
    const reason = prompt('دلیل گزارش این پیام را بنویسید:');
    if (!reason) return;
    try { const d = await post('/api/reports', { reportedUserId: m.senderId, messageId: m.id, reason }); showToast(d.message); }
    catch (e: any) { showToast(e.message, true); }
  };
  const shown = searchResults ?? messages;
  let lastDay = '';

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <header className="glass m-3 mb-0 rounded-3xl px-3 py-2.5 flex items-center gap-3 flex-none">
        <button className="icon-btn md:hidden" aria-label="بازگشت" onClick={onBack}><ArrowRight /></button>
        <button className="flex items-center gap-3 flex-1 min-w-0 text-start" onClick={() => conv.type === 'group' ? onGroupInfo() : conv.other && onShowProfile(conv.other)}>
          <Avatar name={conv.title} url={conv.avatarUrl} online={conv.type === 'private' && conv.other?.online} />
          <span className="min-w-0">
            <b className="block truncate">{conv.title}</b>
            <span className="text-[12px] text-[var(--muted)]">
              {typing ? 'در حال تایپ…' : conv.type === 'group' ? `${faNum(conv.memberCount)} عضو` : lastSeenText(conv.other)}
            </span>
          </span>
        </button>
        <button className="icon-btn" aria-label="جستجوی پیام‌ها" title="جستجوی پیام‌ها" onClick={() => { setSearchOpen(!searchOpen); setSearchResults(null); }}><Search size={20} /></button>
        {conv.type === 'group' && <button className="icon-btn" aria-label="اطلاعات گروه" title="اطلاعات گروه" onClick={onGroupInfo}><Info size={20} /></button>}
      </header>
      {searchOpen && (
        <div className="mx-3 mt-2 glass rounded-2xl p-2 flex gap-2 flex-none">
          <input className="input" placeholder="در پیام‌های این گفتگو جستجو کنید…" value={searchQ} onChange={(e) => setSearchQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && doSearch()} />
          <button className="btn flex-none" onClick={doSearch}>جستجو</button>
          {searchResults && <button className="btn btn-ghost flex-none" onClick={() => setSearchResults(null)}>همه پیام‌ها</button>}
        </div>
      )}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-4 space-y-2" onClick={() => setMenuFor(null)}>
        {searchResults && <p className="text-center text-sm text-[var(--muted)]">{faNum(searchResults.length)} پیام پیدا شد.</p>}
        {!shown.length && <div className="text-center py-14"><MessageCircle size={46} className="mx-auto text-[var(--muted)]" /><p className="font-bold mt-3">هنوز پیامی نیست</p><p className="text-sm text-[var(--muted)]">اولین پیام را شما بفرستید.</p></div>}
        {shown.map((m: Message) => {
          const day = faDate(m.createdAt);
          const showDay = day !== lastDay; lastDay = day;
          const mine = m.senderId === me.id;
          const reactionGroups = Object.entries(m.reactions.reduce((acc: any, r) => { acc[r.emoji] = (acc[r.emoji] || 0) + 1; return acc; }, {}));
          return (
            <div key={m.id}>
              {showDay && <div className="text-center my-3"><span className="chip" style={{ cursor: 'default' }}>{day}</span></div>}
              <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className={`flex ${mine ? 'justify-start' : 'justify-end'} items-end gap-2`}>
                {!mine && conv.type === 'group' && <Avatar name={m.sender?.displayName || '؟'} url={m.sender?.avatarUrl} size={32} />}
                <div className={`bubble ${mine ? 'bubble-mine' : 'bubble-theirs'}`}>
                  {!mine && conv.type === 'group' && <b className="block text-[12px] text-[var(--blue)]">{m.sender?.displayName}</b>}
                  {m.forwarded && !m.isDeleted && <span className="block text-[11px] opacity-75">فوروارد شده</span>}
                  {m.replyTo && !m.isDeleted && (
                    <div className="rounded-xl px-2.5 py-1.5 mb-1.5 text-[12px]" style={{ background: 'rgba(0,0,0,.18)', borderInlineStart: '3px solid var(--blue)' }}>
                      <b>{m.replyTo.senderName}</b><span className="block truncate opacity-85">{m.replyTo.body || 'پیام رسانه‌ای'}</span>
                    </div>
                  )}
                  {m.isDeleted ? <i className="opacity-70">این پیام حذف شده است.</i> : <>
                    {m.kind === 'image' && <img src={m.fileUrl} alt={m.fileName || 'عکس'} />}
                    {m.kind === 'video' && <video src={m.fileUrl} controls />}
                    {m.kind === 'voice' && <audio src={m.fileUrl} controls style={{ maxWidth: '100%' }} />}
                    {m.kind === 'file' && (
                      <a href={m.fileUrl} download={m.fileName} target="_blank" rel="noreferrer" className="flex items-center gap-2 font-bold underline">
                        <Download size={17} /> {m.fileName || 'دانلود فایل'}
                      </a>
                    )}
                    {m.body && <p className="whitespace-pre-wrap">{m.body}</p>}
                  </>}
                  {!!reactionGroups.length && (
                    <div className="flex gap-1 mt-1.5 flex-wrap">
                      {reactionGroups.map(([emoji, count]: any) => (
                        <button key={emoji} className="chip" onClick={() => react(m, emoji)}>{emoji} {faNum(count)}</button>
                      ))}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5 mt-1 text-[11px] opacity-75" dir="ltr" style={{ justifyContent: mine ? 'flex-start' : 'flex-end' }}>
                    <span>{faTime(m.createdAt)}</span>
                    {m.editedAt && <span>· ویرایش‌شده</span>}
                    {mine && !m.isDeleted && (m.readBy.length ? <CheckCheck size={14} /> : <Check size={14} />)}
                  </div>
                  {!m.isDeleted && (
                    <div className="relative">
                      <button className="icon-btn" style={{ width: 28, height: 28, position: 'absolute', bottom: -4, insetInlineEnd: mine ? -34 : undefined, insetInlineStart: mine ? undefined : -34 }}
                        aria-label="گزینه‌های پیام" onClick={(e) => { e.stopPropagation(); setMenuFor(menuFor === m.id ? null : m.id); }}>
                        <Smile size={16} />
                      </button>
                      {menuFor === m.id && (
                        <div className="menu-pop" style={{ bottom: 30, insetInlineEnd: mine ? -40 : undefined, insetInlineStart: mine ? undefined : -40 }} onClick={(e) => e.stopPropagation()}>
                          <div className="flex gap-1 px-2 py-1.5">
                            {['❤️', '😂', '👍', '🔥', '😮', '😢'].map((e) => <button key={e} style={{ width: 'auto', padding: 5, fontSize: 19 }} onClick={() => react(m, e)}>{e}</button>)}
                          </div>
                          <button onClick={() => { setReplyTo(m); setEditing(null); setMenuFor(null); }}><Reply size={16} /> پاسخ</button>
                          <button onClick={() => { setForwardFor(m); setMenuFor(null); }}><Forward size={16} /> فوروارد</button>
                          {mine && <button onClick={() => { setEditing(m); setReplyTo(null); setText(m.body); setMenuFor(null); }}><Pencil size={16} /> ویرایش</button>}
                          {(mine || conv.myRole !== 'member') && <button onClick={() => remove(m)}><Trash2 size={16} /> حذف</button>}
                          {!mine && <button onClick={() => report(m)}><Flag size={16} /> گزارش</button>}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </motion.div>
            </div>
          );
        })}
        {typing && <div className="flex justify-end"><div className="bubble bubble-theirs typing"><span /><span /><span /></div></div>}
      </div>

      {(replyTo || editing) && (
        <div className="mx-3 glass rounded-2xl px-3 py-2 flex items-center gap-2 flex-none">
          {editing ? <Pencil size={16} /> : <Reply size={16} />}
          <span className="flex-1 truncate text-sm">{editing ? 'در حال ویرایش پیام' : `پاسخ به ${replyTo?.sender?.displayName || ''}: ${replyTo?.body || 'پیام رسانه‌ای'}`}</span>
          <button className="icon-btn" aria-label="لغو" onClick={() => { setReplyTo(null); setEditing(null); setText(''); }}><X size={17} /></button>
        </div>
      )}
      {showEmoji && (
        <div className="mx-3 mt-2 glass rounded-2xl p-2 flex flex-wrap gap-1 flex-none">
          {['😀','😂','😍','🥰','😎','🤔','😢','😡','👍','👏','🙏','🔥','❤️','🎉','🌹','☕','⚽','🎮','🚀','💯'].map((e) => (
            <button key={e} className="icon-btn" style={{ fontSize: 22 }} onClick={() => setText(text + e)}>{e}</button>
          ))}
        </div>
      )}
      <div className="p-3 flex-none">
        <div className="glass rounded-[24px] p-2 flex items-end gap-1.5">
          <input ref={fileRef} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = ''; }} />
          <button className="icon-btn" aria-label="ارسال فایل، عکس یا ویدیو" title="ارسال فایل، عکس یا ویدیو" onClick={() => fileRef.current?.click()}><Paperclip size={21} /></button>
          <button className="icon-btn" aria-label="ایموجی" title="ایموجی" onClick={() => setShowEmoji(!showEmoji)}><Smile size={21} /></button>
          <textarea className="input" rows={1} style={{ border: 0, background: 'transparent', resize: 'none', maxHeight: 130 }}
            placeholder={recording ? 'در حال ضبط پیام صوتی…' : 'پیام بنویسید…'} value={text}
            onChange={(e) => {
              setText(e.target.value); emitTyping(true);
              clearTimeout(typingTimer.current); typingTimer.current = setTimeout(() => emitTyping(false), 1600);
            }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
          {text.trim() || editing
            ? <button className="btn" style={{ borderRadius: 16, padding: 12 }} aria-label="ارسال" disabled={sending} onClick={() => send()}><Send size={19} /></button>
            : <button className="btn" style={{ borderRadius: 16, padding: 12, background: recording ? 'linear-gradient(135deg,#ef4444,#ec4899)' : undefined }} aria-label="پیام صوتی" title="پیام صوتی" onClick={toggleRecord}>{recording ? <Square size={19} /> : <Mic size={19} />}</button>}
        </div>
      </div>

      {forwardFor && (
        <Modal title="فوروارد به…" onClose={() => setForwardFor(null)}>
          <div className="space-y-1">
            {conversations.map((c: Conversation) => (
              <button key={c.id} className="row-item" onClick={async () => {
                try { await post(`/api/messages/${forwardFor.id}/forward`, { conversationId: c.id }); showToast(`به «${c.title}» فوروارد شد.`); setForwardFor(null); onRefresh(); }
                catch (e: any) { showToast(e.message, true); }
              }}>
                <Avatar name={c.title} url={c.avatarUrl} size={42} /><b>{c.title}</b>
              </button>
            ))}
          </div>
        </Modal>
      )}
    </div>
  );
}

function ProfileView({ user, me, onChat, showToast, goSettings, compact }: any) {
  const [full, setFull] = useState<PublicUser>(user);
  useEffect(() => {
    if (user.id !== me.id) api(`/api/users/${user.id}`).then((d) => setFull(d.user)).catch(() => {});
    else setFull(user);
  }, [user.id]);
  const isMe = user.id === me.id;
  return (
    <div className={compact ? '' : 'py-3'}>
      {!compact && <h2 className="font-black text-xl mb-4">پروفایل</h2>}
      <div className="glass rounded-[28px] p-7 text-center">
        <div className="flex justify-center"><Avatar name={full.displayName} url={full.avatarUrl} online={full.online} size={104} /></div>
        <h3 className="font-black text-2xl mt-4">{full.displayName}</h3>
        <p className="text-[var(--muted)]" dir="ltr">@{full.username}</p>
        {full.bio && <p className="mt-3 leading-8">{full.bio}</p>}
        <p className="mt-3 text-sm font-bold" style={{ color: full.online ? 'var(--green)' : 'var(--muted)' }}>{lastSeenText(full)}</p>
        <p className="text-xs text-[var(--muted)] mt-1">عضویت از {faDate(full.createdAt)}</p>
        {full.role === 'admin' && <span className="chip mt-3" style={{ cursor: 'default' }}><ShieldCheck size={14} /> مدیر سامانه</span>}
        <div className="flex flex-wrap justify-center gap-2 mt-6">
          {isMe && goSettings && <button className="btn" onClick={goSettings}><Pencil size={16} /> ویرایش پروفایل</button>}
          {!isMe && <>
            <button className="btn" onClick={() => onChat(full.id)}><Send size={16} /> ارسال پیام</button>
            <button className="btn btn-ghost" onClick={async () => { try { const d = full.isContact ? await del(`/api/contacts/${full.id}`) : await post(`/api/contacts/${full.id}`); showToast(d.message); setFull({ ...full, isContact: !full.isContact }); } catch (e: any) { showToast(e.message, true); } }}>
              <UserPlus size={16} /> {full.isContact ? 'حذف از مخاطبین' : 'افزودن به مخاطبین'}
            </button>
            <button className="btn btn-ghost" onClick={async () => { try { const d = full.isBlockedByMe ? await del(`/api/users/${full.id}/block`) : await post(`/api/users/${full.id}/block`); showToast(d.message); setFull({ ...full, isBlockedByMe: !full.isBlockedByMe }); } catch (e: any) { showToast(e.message, true); } }}>
              <Ban size={16} /> {full.isBlockedByMe ? 'رفع مسدودی' : 'مسدود کردن'}
            </button>
            <button className="btn btn-ghost" onClick={async () => {
              const reason = prompt('دلیل گزارش این کاربر را بنویسید:'); if (!reason) return;
              try { const d = await post('/api/reports', { reportedUserId: full.id, reason }); showToast(d.message); } catch (e: any) { showToast(e.message, true); }
            }}><Flag size={16} /> گزارش</button>
          </>}
        </div>
      </div>
    </div>
  );
}

function SettingsView({ me, setMe, showToast, onLogout, onProfile }: any) {
  const [displayName, setDisplayName] = useState(me.displayName);
  const [bio, setBio] = useState(me.bio || '');
  const [passwords, setPasswords] = useState({ current: '', next: '' });
  const [blocked, setBlocked] = useState<PublicUser[]>([]);
  const avatarRef = useRef<HTMLInputElement>(null);
  const loadBlocked = () => api('/api/blocked').then((d) => setBlocked(d.users)).catch(() => {});
  useEffect(() => { loadBlocked(); }, []);
  const saveProfile = async (extra: any = {}) => {
    try {
      const d = await put('/api/profile', { displayName, bio, privacy: me.privacy, settings: me.settings, ...extra });
      setMe(d.user); showToast(d.message);
    } catch (e: any) { showToast(e.message, true); }
  };
  const togglePrivacy = (key: string) => saveProfile({ privacy: { ...me.privacy, [key]: !me.privacy[key] } });
  const toggleSetting = (key: string) => saveProfile({ settings: { ...me.settings, [key]: !me.settings[key] } });
  const setTheme = (theme: string) => saveProfile({ settings: { ...me.settings, theme } });
  const settingRow = (icon: any, title: string, desc: string, control: any) => {
    const Icon = icon;
    return (
      <div className="flex items-center gap-3 py-3.5 border-b border-[var(--border)] last:border-0">
        <span className="avatar" style={{ width: 42, height: 42 }}><Icon size={19} /></span>
        <span className="flex-1"><b className="block text-[15px]">{title}</b><span className="text-[12.5px] text-[var(--muted)]">{desc}</span></span>
        {control}
      </div>
    );
  };
  return (
    <div className="py-3 space-y-4">
      <h2 className="font-black text-xl">تنظیمات</h2>
      <section className="glass rounded-3xl p-5">
        <h3 className="font-extrabold mb-4">ویرایش پروفایل</h3>
        <div className="flex items-center gap-4 mb-4">
          <Avatar name={me.displayName} url={me.avatarUrl} online size={72} />
          <div>
            <input ref={avatarRef} type="file" accept="image/*" hidden onChange={async (e) => {
              const f = e.target.files?.[0]; if (!f) return;
              const fd = new FormData(); fd.append('file', f);
              try { const d = await api('/api/profile/avatar', { method: 'POST', body: fd }); setMe(d.user); showToast(d.message); }
              catch (err: any) { showToast(err.message, true); }
            }} />
            <button className="btn btn-ghost" onClick={() => avatarRef.current?.click()}><Camera size={16} /> تغییر عکس پروفایل</button>
            <p className="text-xs text-[var(--muted)] mt-2">@{me.username} · {me.email}</p>
          </div>
        </div>
        <div className="space-y-3">
          <div><label className="lbl">نام نمایشی</label><input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></div>
          <div><label className="lbl">بیوگرافی</label><textarea className="input" rows={2} placeholder="درباره خودتان بنویسید…" value={bio} onChange={(e) => setBio(e.target.value)} /></div>
          <button className="btn" onClick={() => saveProfile()}>ذخیره تغییرات</button>
        </div>
      </section>

      <section className="glass rounded-3xl p-5">
        <h3 className="font-extrabold">حریم خصوصی و اعلان‌ها</h3>
        {settingRow(Eye, 'نمایش وضعیت آنلاین', 'دیگران آنلاین بودن شما را ببینند', <Switch on={me.privacy.showOnline} onClick={() => togglePrivacy('showOnline')} />)}
        {settingRow(Eye, 'نمایش آخرین بازدید', 'زمان آخرین حضور شما نمایش داده شود', <Switch on={me.privacy.showLastSeen} onClick={() => togglePrivacy('showLastSeen')} />)}
        {settingRow(Bell, 'اعلان پیام جدید', 'برای پیام‌های تازه اعلان بگیرید', <Switch on={me.settings.notifications} onClick={() => toggleSetting('notifications')} />)}
        {settingRow(Volume2, 'صدای اعلان', 'هنگام پیام جدید صدا پخش شود', <Switch on={me.settings.sound} onClick={() => toggleSetting('sound')} />)}
        {settingRow(me.settings.theme === 'light' ? Sun : Moon, 'پوسته برنامه', me.settings.theme === 'light' ? 'پوسته روشن فعال است' : 'پوسته تیره فعال است',
          <button className="btn btn-ghost" onClick={() => setTheme(me.settings.theme === 'light' ? 'dark' : 'light')}>{me.settings.theme === 'light' ? 'تیره کن' : 'روشن کن'}</button>)}
      </section>

      <section className="glass rounded-3xl p-5">
        <h3 className="font-extrabold mb-4 flex items-center gap-2"><Lock size={18} /> تغییر رمز عبور</h3>
        <div className="space-y-3">
          <input className="input" type="password" placeholder="رمز عبور فعلی" value={passwords.current} onChange={(e) => setPasswords({ ...passwords, current: e.target.value })} />
          <input className="input" type="password" placeholder="رمز عبور جدید" value={passwords.next} onChange={(e) => setPasswords({ ...passwords, next: e.target.value })} />
          <button className="btn" onClick={async () => {
            try { const d = await post('/api/auth/change-password', { currentPassword: passwords.current, newPassword: passwords.next }); showToast(d.message); setPasswords({ current: '', next: '' }); }
            catch (e: any) { showToast(e.message, true); }
          }}>تغییر رمز عبور</button>
        </div>
      </section>

      <section className="glass rounded-3xl p-5">
        <h3 className="font-extrabold mb-2 flex items-center gap-2"><Ban size={18} /> کاربران مسدودشده</h3>
        {!blocked.length && <p className="text-sm text-[var(--muted)] py-2">هیچ کاربری را مسدود نکرده‌اید.</p>}
        {blocked.map((u) => (
          <div key={u.id} className="row-item">
            <Avatar name={u.displayName} url={u.avatarUrl} size={42} />
            <span className="flex-1"><b className="block">{u.displayName}</b><span className="text-xs text-[var(--muted)]">@{u.username}</span></span>
            <button className="btn btn-ghost" onClick={async () => { await del(`/api/users/${u.id}/block`); showToast('مسدودی برداشته شد.'); loadBlocked(); }}>رفع مسدودی</button>
          </div>
        ))}
      </section>

      <button className="btn btn-danger w-full" onClick={onLogout}><LogOut size={17} /> خروج از حساب</button>
    </div>
  );
}

function AdminView({ me, showToast, onRefresh }: any) {
  const [stats, setStats] = useState<any>(null);
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [groups, setGroups] = useState<any[]>([]);
  const [reports, setReports] = useState<any[]>([]);
  const [tab, setTab] = useState<'users' | 'groups' | 'reports'>('users');
  const load = async () => {
    try {
      const [s, u, g, r] = await Promise.all([api('/api/admin/stats'), api('/api/admin/users'), api('/api/admin/groups'), api('/api/admin/reports')]);
      setStats(s.stats); setUsers(u.users); setGroups(g.groups); setReports(r.reports);
    } catch (e: any) { showToast(e.message, true); }
  };
  useEffect(() => { load(); }, []);
  const act = async (fn: () => Promise<any>) => { try { const d = await fn(); showToast(d.message || 'انجام شد.'); load(); onRefresh(); } catch (e: any) { showToast(e.message, true); } };
  const cards = stats ? [
    ['کاربران', stats.users], ['پیام‌ها', stats.messages], ['گروه‌ها', stats.groups],
    ['پیام‌های امروز', stats.messagesToday], ['کاربران جدید امروز', stats.newUsersToday],
    ['آنلاین اکنون', stats.onlineNow], ['گزارش‌های باز', stats.openReports],
  ] : [];
  return (
    <div className="py-3">
      <h2 className="font-black text-xl mb-4 flex items-center gap-2"><ShieldCheck /> پنل مدیریت</h2>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
        {cards.map(([label, value]: any) => (
          <div key={label} className="glass stat-card text-center">
            <b className="text-2xl block" style={{ background: 'linear-gradient(135deg,var(--purple),var(--blue))', WebkitBackgroundClip: 'text', color: 'transparent' }}>{faNum(value)}</b>
            <span className="text-[12.5px] text-[var(--muted)] font-bold">{label}</span>
          </div>
        ))}
      </div>
      <div className="flex gap-2 mb-4">
        {([['users', 'کاربران'], ['groups', 'گروه‌ها'], ['reports', 'گزارش‌ها']] as const).map(([k, label]) => (
          <button key={k} className={`btn ${tab === k ? '' : 'btn-ghost'}`} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      {tab === 'users' && users.map((u) => (
        <div key={u.id} className="row-item glass mb-2">
          <Avatar name={u.displayName} url={u.avatarUrl} online={u.online} size={44} />
          <span className="flex-1 min-w-0">
            <b className="block truncate">{u.displayName} {u.role === 'admin' && <span className="chip">مدیر</span>} {u.isBanned && <span className="chip" style={{ color: 'var(--red)' }}>مسدود</span>}</b>
            <span className="text-xs text-[var(--muted)]">@{u.username} · عضویت {faShortDate(u.createdAt)}</span>
          </span>
          {u.id !== me.id && <>
            {u.isBanned
              ? <button className="btn btn-ghost" onClick={() => act(() => post(`/api/admin/users/${u.id}/unban`))}>رفع مسدودی</button>
              : <button className="btn btn-ghost" onClick={() => act(() => post(`/api/admin/users/${u.id}/ban`))}>مسدود کردن</button>}
            <button className="icon-btn" aria-label="حذف حساب" title="حذف حساب" onClick={() => { if (confirm(`حساب «${u.displayName}» برای همیشه حذف شود؟`)) act(() => del(`/api/admin/users/${u.id}`)); }}><Trash2 size={18} /></button>
          </>}
        </div>
      ))}
      {tab === 'groups' && <>
        {!groups.length && <p className="text-center text-[var(--muted)] py-8">گروهی وجود ندارد.</p>}
        {groups.map((g) => (
          <div key={g.id} className="row-item glass mb-2">
            <Avatar name={g.title} url={g.avatarUrl} size={44} />
            <span className="flex-1"><b className="block">{g.title}</b><span className="text-xs text-[var(--muted)]">{faNum(g.memberCount)} عضو · ساخته‌شده در {faShortDate(g.createdAt)}</span></span>
            <button className="btn btn-danger" onClick={() => { if (confirm(`گروه «${g.title}» حذف شود؟`)) act(() => del(`/api/admin/groups/${g.id}`)); }}>حذف گروه</button>
          </div>
        ))}
      </>}
      {tab === 'reports' && <>
        {!reports.length && <p className="text-center text-[var(--muted)] py-8">گزارشی ثبت نشده است.</p>}
        {reports.map((r) => (
          <div key={r.id} className="glass rounded-3xl p-4 mb-2">
            <div className="flex items-start gap-2">
              <CircleAlert className="text-[var(--pink)] flex-none mt-1" size={19} />
              <div className="flex-1">
                <b>{r.reason}</b>
                <p className="text-xs text-[var(--muted)] mt-1">
                  گزارش‌دهنده: {r.reporter?.displayName || '—'} · کاربر گزارش‌شده: {r.reportedUser?.displayName || '—'} · {faDate(r.createdAt)}
                </p>
                <span className="chip mt-2" style={{ cursor: 'default' }}>{r.status === 'open' ? 'در انتظار رسیدگی' : 'رسیدگی‌شده'}</span>
              </div>
            </div>
            {r.status === 'open' && (
              <div className="flex gap-2 mt-3">
                <button className="btn" onClick={() => act(() => post(`/api/admin/reports/${r.id}/resolve`, {}))}>رسیدگی شد</button>
                {r.messageId && <button className="btn btn-danger" onClick={() => act(() => post(`/api/admin/reports/${r.id}/resolve`, { deleteMessage: true }))}>حذف پیام و رسیدگی</button>}
              </div>
            )}
          </div>
        ))}
      </>}
    </div>
  );
}

function MemberPicker({ selected, setSelected }: any) {
  const [q, setQ] = useState(''); const [results, setResults] = useState<PublicUser[]>([]);
  useEffect(() => {
    if (!q.trim()) { setResults([]); return; }
    const t = setTimeout(() => api(`/api/users/search?q=${encodeURIComponent(q)}`).then((d) => setResults(d.users)).catch(() => {}), 300);
    return () => clearTimeout(t);
  }, [q]);
  const toggle = (u: PublicUser) => setSelected(selected.some((s: PublicUser) => s.id === u.id) ? selected.filter((s: PublicUser) => s.id !== u.id) : [...selected, u]);
  return (
    <div>
      <label className="lbl">افزودن اعضا</label>
      <input className="input" placeholder="نام کاربری یا نام عضو را جستجو کنید…" value={q} onChange={(e) => setQ(e.target.value)} />
      {!!selected.length && (
        <div className="flex flex-wrap gap-1.5 mt-2">
          {selected.map((u: PublicUser) => <button key={u.id} className="chip" onClick={() => toggle(u)}>{u.displayName} <X size={13} /></button>)}
        </div>
      )}
      <div className="mt-2 max-h-52 overflow-y-auto">
        {results.map((u) => (
          <button key={u.id} className="row-item" onClick={() => toggle(u)}>
            <Avatar name={u.displayName} url={u.avatarUrl} online={u.online} size={40} />
            <span className="flex-1 text-start"><b className="block">{u.displayName}</b><span className="text-xs text-[var(--muted)]">@{u.username}</span></span>
            {selected.some((s: PublicUser) => s.id === u.id) && <Check className="text-[var(--green)]" />}
          </button>
        ))}
      </div>
    </div>
  );
}
function CreateGroupModal({ onClose, showToast, onCreated }: any) {
  const [name, setName] = useState(''); const [description, setDescription] = useState('');
  const [members, setMembers] = useState<PublicUser[]>([]); const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim()) return showToast('نام گروه را وارد کنید.', true);
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('name', name); fd.append('description', description);
      fd.append('memberIds', JSON.stringify(members.map((m) => m.id)));
      if (file) fd.append('file', file);
      const d = await api('/api/groups', { method: 'POST', body: fd });
      showToast('گروه ساخته شد.'); onCreated(d.conversation);
    } catch (e: any) { showToast(e.message, true); } finally { setBusy(false); }
  };
  return (
    <Modal title="ساخت گروه جدید" onClose={onClose}>
      <div className="space-y-4">
        <div className="flex items-center gap-4">
          <Avatar name={name || 'گ'} url={file ? URL.createObjectURL(file) : ''} size={64} />
          <label className="btn btn-ghost" style={{ cursor: 'pointer' }}>
            <Camera size={16} /> تصویر گروه
            <input type="file" accept="image/*" hidden onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </label>
        </div>
        <div><label className="lbl">نام گروه</label><input className="input" placeholder="مثلاً دوستان صمیمی" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div><label className="lbl">توضیحات گروه</label><textarea className="input" rows={2} placeholder="این گروه درباره چیست؟" value={description} onChange={(e) => setDescription(e.target.value)} /></div>
        <MemberPicker selected={members} setSelected={setMembers} />
        <div className="flex gap-2">
          <button className="btn flex-1" disabled={busy} onClick={submit}>{busy ? 'در حال ساخت…' : 'ساخت گروه'}</button>
          <button className="btn btn-ghost" onClick={onClose}>لغو</button>
        </div>
      </div>
    </Modal>
  );
}
function GroupInfoModal({ conv, me, onClose, showToast, onRefresh, onLeft, onProfile }: any) {
  const [members, setMembers] = useState<PublicUser[]>([]);
  const [name, setName] = useState(conv.title); const [description, setDescription] = useState(conv.description || '');
  const [onlyAdmins, setOnlyAdmins] = useState(!!conv.permissions?.onlyAdminsCanSend);
  const [newMembers, setNewMembers] = useState<PublicUser[]>([]);
  const isAdmin = conv.myRole === 'admin' || conv.myRole === 'owner';
  const isOwner = conv.myRole === 'owner';
  const load = () => api(`/api/groups/${conv.id}/members`).then((d) => setMembers(d.members)).catch((e) => showToast(e.message, true));
  useEffect(() => { load(); }, []);
  const inviteLink = `${location.origin}/?invite=${conv.inviteCode}`;
  const act = async (fn: () => Promise<any>, after?: () => void) => {
    try { const d = await fn(); showToast(d.message || 'انجام شد.'); load(); onRefresh(); after?.(); }
    catch (e: any) { showToast(e.message, true); }
  };
  return (
    <Modal title="اطلاعات گروه" onClose={onClose}>
      <div className="text-center mb-4">
        <div className="flex justify-center"><Avatar name={conv.title} url={conv.avatarUrl} size={84} /></div>
        <h3 className="font-black text-xl mt-3">{conv.title}</h3>
        {conv.description && <p className="text-[var(--muted)] text-sm mt-1">{conv.description}</p>}
        <p className="text-xs text-[var(--muted)] mt-1">{faNum(members.length)} عضو</p>
      </div>
      <div className="glass rounded-2xl p-3 flex items-center gap-2 mb-4">
        <Link2 size={17} className="flex-none" />
        <input className="input" dir="ltr" style={{ textAlign: 'left', fontSize: 12 }} readOnly value={inviteLink} onFocus={(e) => e.target.select()} />
        <button className="btn flex-none" onClick={async () => { await navigator.clipboard.writeText(inviteLink).catch(() => {}); showToast('لینک دعوت کپی شد.'); }}>کپی لینک دعوت</button>
      </div>
      {isAdmin && (
        <div className="space-y-3 mb-5">
          <div><label className="lbl">نام گروه</label><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label className="lbl">توضیحات</label><textarea className="input" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} /></div>
          <div className="flex items-center gap-3">
            <span className="flex-1"><b className="block text-[14px]">فقط مدیرها پیام بفرستند</b><span className="text-xs text-[var(--muted)]">اعضای عادی فقط پیام‌ها را می‌خوانند</span></span>
            <Switch on={onlyAdmins} onClick={() => setOnlyAdmins(!onlyAdmins)} />
          </div>
          <button className="btn" onClick={() => {
            const fd = new FormData(); fd.append('name', name); fd.append('description', description); fd.append('onlyAdminsCanSend', String(onlyAdmins));
            act(() => api(`/api/groups/${conv.id}`, { method: 'PUT', body: fd }));
          }}>ذخیره تغییرات گروه</button>
          <MemberPicker selected={newMembers} setSelected={setNewMembers} />
          {!!newMembers.length && (
            <button className="btn btn-ghost" onClick={async () => {
              for (const u of newMembers) await post(`/api/groups/${conv.id}/members`, { userId: u.id }).catch(() => {});
              showToast('اعضای جدید اضافه شدند.'); setNewMembers([]); load(); onRefresh();
            }}>افزودن {faNum(newMembers.length)} عضو انتخاب‌شده</button>
          )}
        </div>
      )}
      <h4 className="font-extrabold mb-2">اعضای گروه</h4>
      <div className="space-y-1 max-h-72 overflow-y-auto">
        {members.map((u) => (
          <div key={u.id} className="row-item">
            <button onClick={() => onProfile(u)} aria-label="مشاهده پروفایل"><Avatar name={u.displayName} url={u.avatarUrl} online={u.online} size={42} /></button>
            <span className="flex-1 min-w-0">
              <b className="block truncate">{u.displayName} {u.id === me.id && '(شما)'}</b>
              <span className="text-xs text-[var(--muted)]">@{u.username} · {u.online ? 'آنلاین' : 'آفلاین'}</span>
            </span>
            {u.groupRole === 'owner' && <span className="chip" style={{ cursor: 'default' }}><Crown size={13} /> مالک</span>}
            {u.groupRole === 'admin' && <span className="chip" style={{ cursor: 'default' }}>مدیر</span>}
            {isOwner && u.groupRole !== 'owner' && u.id !== me.id && (
              <button className="btn btn-ghost" style={{ padding: '7px 11px', fontSize: 12 }}
                onClick={() => act(() => post(`/api/groups/${conv.id}/members/${u.id}/role`, { role: u.groupRole === 'admin' ? 'member' : 'admin' }))}>
                {u.groupRole === 'admin' ? 'حذف مدیریت' : 'مدیر کردن'}
              </button>
            )}
            {isAdmin && u.groupRole !== 'owner' && u.id !== me.id && (
              <button className="icon-btn" aria-label="حذف عضو" title="حذف عضو"
                onClick={() => { if (confirm(`«${u.displayName}» از گروه حذف شود؟`)) act(() => del(`/api/groups/${conv.id}/members/${u.id}`)); }}>
                <Trash2 size={17} />
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="flex gap-2 mt-5">
        {!isOwner && <button className="btn btn-danger flex-1" onClick={() => { if (confirm('از این گروه خارج می‌شوید؟')) act(() => del(`/api/groups/${conv.id}/members/${me.id}`), onLeft); }}>ترک گروه</button>}
        {isOwner && <button className="btn btn-danger flex-1" onClick={() => { if (confirm('گروه و همه پیام‌هایش برای همیشه حذف شود؟')) act(() => del(`/api/groups/${conv.id}`), onLeft); }}>حذف گروه</button>}
        <button className="btn btn-ghost" onClick={onClose}>بستن</button>
      </div>
    </Modal>
  );
}
