'use strict';
/* =========================================================
   لعبة X-O — نسخة 3
   الأونلاين شغال على MQTT عام (WebSocket) وكل رسالة موقعة
   بمفتاح اللاعب، والغرف الخاصة محتواها مشفر.
   ========================================================= */

const NS = 'xo3';
const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const TURN_MS = 20000;
const PUBLISH_EVERY_MS = 3000;
const TAKEOVER_AFTER_MS = 10000;
const LOBBY_FRESH_MS = 13000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;
const MAX_CHAT = 30;
const LS = { id: 'xo3.identity', name: 'xo3.name', ai: 'xo3.ai', wins: 'xo3.wins' };

const $ = (id) => document.getElementById(id);
const te = new TextEncoder();
const td = new TextDecoder();

/* ================= أدوات عامة ================= */
function b64(buf) {
    let s = '';
    const b = new Uint8Array(buf);
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
}
function unb64(str) {
    let norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
    while (norm.length % 4) norm += '=';
    const s = atob(norm);
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b;
}
function b64url(buf) { return b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function randHex(n) {
    const b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function sha256hex(str) {
    const d = await crypto.subtle.digest('SHA-256', te.encode(str));
    return Array.from(new Uint8Array(d)).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function cleanText(str, max) {
    return String(str == null ? '' : str).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function toast(msg, ms) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms || 3200);
}

/* ================= هوية اللاعب ================= */
let ME = null;
let privKeyObj = null;

async function loadIdentity() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS.id) || 'null'); } catch (e) { saved = null; }
    if (!saved || !saved.priv || !saved.pub) {
        const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
        const pub = b64url(await crypto.subtle.exportKey('raw', kp.publicKey));
        saved = { priv: jwk, pub: pub };
        try { localStorage.setItem(LS.id, JSON.stringify(saved)); } catch (e) { /* التخزين مقفول */ }
    }
    const id = (await sha256hex(saved.pub)).slice(0, 12);
    ME = { id: id, raw: saved.pub, jwk: saved.priv, name: loadName() };
}
function loadName() {
    let n = '';
    try { n = localStorage.getItem(LS.name) || ''; } catch (e) { n = ''; }
    return cleanText(n, 16);
}
function saveName(n) {
    ME.name = cleanText(n, 16);
    try { localStorage.setItem(LS.name, ME.name); } catch (e) { /* ignore */ }
}
async function getPrivKey() {
    if (!privKeyObj) privKeyObj = await crypto.subtle.importKey('jwk', ME.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return privKeyObj;
}
async function signStr(str) {
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await getPrivKey(), te.encode(str));
    return b64(sig);
}
async function verifyStr(pubB64, str, sigB64) {
    try {
        const key = await crypto.subtle.importKey('raw', unb64(pubB64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(sigB64), te.encode(str));
    } catch (e) { return false; }
}

/* ================= تشفير الغرفة ================= */
async function deriveKey(secret) {
    const d = await crypto.subtle.digest('SHA-256', te.encode('xo3|room|' + secret));
    return crypto.subtle.importKey('raw', d, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function sealObj(obj, key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, te.encode(JSON.stringify(obj)));
    return { i: b64(iv), c: b64(ct) };
}
async function openObj(pack, key) {
    try {
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(pack.i) }, key, unb64(pack.c));
        return JSON.parse(td.decode(pt));
    } catch (e) { return null; }
}
async function roomTargets(id, secret, isPublic) {
    if (isPublic) return { topic: NS + '/r/' + id, secret: 'pub|' + id, isPublic: true };
    const h = (await sha256hex('priv|' + secret)).slice(0, 10);
    return { topic: NS + '/p/' + id + '-' + h, secret: 'priv|' + secret, isPublic: false };
}
function makeCode() {
    let out = '';
    const rnd = crypto.getRandomValues(new Uint8Array(CODE_LEN));
    for (let i = 0; i < CODE_LEN; i++) out += CODE_ALPHABET[rnd[i] % CODE_ALPHABET.length];
    return out;
}

/* ================= الاتصال ================= */
let client = null;
let brokerUrl = '';
let connecting = null;
const handlers = new Map();
const wildcardHandlers = new Map();

function topicMatches(filter, topic) {
    const f = String(filter).split('/');
    const t = String(topic).split('/');
    if (f.length !== t.length) return false;
    for (let i = 0; i < f.length; i++) {
        if (f[i] === '+' || f[i] === '#') continue;
        if (f[i] !== t[i]) return false;
    }
    return true;
}
function dispatchMessage(topic, payload) {
    const exact = handlers.get(topic);
    if (exact) { try { exact(payload, topic); } catch (e) { /* ignore */ } return; }
    wildcardHandlers.forEach((fn, filter) => {
        if (topicMatches(filter, topic)) { try { fn(payload, topic); } catch (e) { /* ignore */ } }
    });
}

function netStatus(text, ok) {
    const el = $('net-banner');
    if (!el) return;
    if (!text) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    el.classList.toggle('ok', !!ok);
    const t = $('net-banner-text');
    if (t) t.textContent = text;
}
function connectOne(url) {
    return new Promise((resolve) => {
        let settled = false;
        let c = null;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (!val && c) { try { c.end(true); } catch (e) { /* ignore */ } }
            resolve(val);
        };
        const timer = setTimeout(() => finish(null), 9000);
        try {
            c = mqtt.connect(url, {
                connectTimeout: 8000,
                reconnectPeriod: 3000,
                keepalive: 30,
                clean: true,
                clientId: 'xo3_' + randHex(8)
            });
        } catch (e) { finish(null); return; }
        c.once('connect', () => finish(c));
        c.once('error', () => { /* keep waiting for timeout or a later retry */ });
    });
}
async function ensureClient() {
    if (client && client.connected) return client;
    if (connecting) return connecting;
    netStatus('جاري الاتصال بالسيرفر...');
    connecting = (async () => {
        for (let i = 0; i < BROKERS.length; i++) {
            const c = await connectOne(BROKERS[i]);
            if (c) {
                client = c;
                brokerUrl = BROKERS[i];
                wireClient(c);
                netStatus('متصل', true);
                setTimeout(() => netStatus(''), 1500);
                return c;
            }
        }
        connecting = null;
        netStatus('مش قادر أوصل للسيرفر. اتأكد من النت وجرب تاني.', false);
        return null;
    })();
    return connecting;
}
function wireClient(c) {
    c.on('message', (topic, payload) => {
        dispatchMessage(topic, payload.toString());
    });
    c.on('connect', () => {
        netStatus('متصل', true);
        setTimeout(() => netStatus(''), 1200);
        if (room) { subscribe(room.topic); subscribe(room.topic + '/in'); }
        subscribe(NS + '/r/+');
        subscribe(NS + '/lb/+');
        if (role === 'host') publishState();
    });
    c.on('close', () => { netStatus('الاتصال اتقطع، بحاول أرجع...', false); });
    c.on('error', () => { /* handled by close */ });
    subscribe(NS + '/r/+');
    subscribe(NS + '/lb/+');
}
function subscribe(topic, handler) {
    if (!client) return;
    if (handler) {
        if (topic.indexOf('+') !== -1 || topic.indexOf('#') !== -1) wildcardHandlers.set(topic, handler);
        else handlers.set(topic, handler);
    }
    client.subscribe(topic, { qos: 0 }, () => { /* ignore errors */ });
}
function unsubscribe(topic) {
    handlers.delete(topic);
    wildcardHandlers.delete(topic);
    if (client) client.unsubscribe(topic, () => { /* ignore */ });
}
function clearRetained(topic) {
    if (!client || !client.connected) return;
    client.publish(topic, '', { qos: 0, retain: true });
}
function pub(topic, obj, retain) {
    if (!client || !client.connected) return;
    client.publish(topic, JSON.stringify(obj), { qos: 0, retain: !!retain });
}

/* ================= حالة الغرفة ================= */
let room = null;       // {id, secret, topic, key, isPublic, code}
let state = null;      // آخر حالة موثوقة
let role = 'none';     // host | guest | none
let lastStateAt = 0;
let myEpoch = 0;
let joinedOnce = false;
let hostTimer = null;
let guestTimer = null;
let restartTimer = null;
let seenIntents = new Set();
let lobby = new Map(); // roomId -> state (public)

function nowMs() { return Date.now(); }
function freshState(st) { return st && st.hb && (nowMs() - st.hb) < LOBBY_FRESH_MS; }

async function signEnvelope(t, body) {
    const ts = nowMs();
    const sig = await signStr(JSON.stringify([t, ME.id, ts, body]));
    return { t: t, by: ME.id, ts: ts, body: body, sig: sig };
}
async function verifyEnvelope(env, pubB64) {
    if (!env || !env.t || !env.by || !env.sig || !env.body) return false;
    return verifyStr(pubB64, JSON.stringify([env.t, env.by, env.ts, env.body]), env.sig);
}
function pubFor(byId, body) {
    if (state && state.host && state.host.id === byId) return state.host.raw;
    if (state && state.guest && state.guest.id === byId) return state.guest.raw;
    if (body && body.raw) return body.raw;
    if (body && body.host && body.host.raw) return body.host.raw;
    return null;
}

function syncNameFromInput() {
    const el = $('p1-input');
    if (!el) return;
    const typed = cleanText(el.value, 16);
    if (typed && typed !== ME.name) {
        saveName(typed);
        publishLeaderboard();
    }
}

/* ---------- إنشاء غرفة ---------- */
async function createRoom(isPublic) {
    syncNameFromInput();
    if (!ME.name) { toast('اكتب اسمك الأول'); return; }
    const c = await ensureClient();
    if (!c) return;
    let id = '';
    let secret = '';
    let targets = null;
    for (let tries = 0; tries < 6; tries++) {
        id = makeCode();
        secret = isPublic ? '' : randHex(16);
        targets = await roomTargets(id, secret, isPublic);
        targets.key = await deriveKey(targets.secret);
        const existing = await readRetained(targets.topic, 700);
        if (!existing) break;
        const st = await decodeState(existing, targets);
        if (!freshState(st)) { clearRetained(targets.topic); break; }
        targets = null;
    }
    if (!targets) { toast('مش لاقي كود فاضي، جرب تاني'); return; }

    const key = await deriveKey(targets.secret);
    room = { id: id, secret: secret, topic: targets.topic, key: key, isPublic: isPublic };
    role = 'host';
    joinedOnce = false;
    myEpoch = 1;
    const mySym = userSymbol;
    state = newState(id, isPublic, mySym);
    state.host = { id: ME.id, name: ME.name, sym: mySym, raw: ME.raw };
    state.guest = null;
    state.active = false;
    state.deadline = 0;
    state.turn = 'X';
    lastStateAt = nowMs();
    attachRoom();
    publishState();
    openGameScreen();
    renderOnline();
    setStatus('في انتظار انضمام اللاعب الثاني... ⏳');
}
function newState(id, isPublic, mySym) {
    return {
        v: 3, id: id, isPublic: !!isPublic, epoch: 1,
        host: null, guest: null,
        board: ['', '', '', '', '', '', '', '', ''],
        turn: 'X', active: false, winner: null, winIndex: null,
        deadline: 0, round: 0,
        scores: { host: 0, guest: 0, ties: 0 },
        chat: [], swap: null,
        updatedAt: nowMs(), hb: nowMs(), seq: 0
    };
}
function attachRoom() {
    subscribe(room.topic, (payload) => { onRoomPayload(payload); });
    subscribe(room.topic + '/in', (payload) => { onIntentPayload(payload); });
    startHostLoop();
    startGuestLoop();
}
function detachRoom() {
    if (room) {
        unsubscribe(room.topic);
        unsubscribe(room.topic + '/in');
    }
    stopHostLoop();
    stopGuestLoop();
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
}

/* ---------- قراءة رسالة محفوظة (retained) ---------- */
function readRetained(topic, ms) {
    return new Promise((resolve) => {
        if (!client) { resolve(null); return; }
        let done = false;
        const t = setTimeout(() => {
            if (done) return;
            done = true;
            handlers.delete(topic);
            resolve(null);
        }, ms);
        handlers.set(topic, (payload) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            handlers.delete(topic);
            try { resolve(JSON.parse(payload)); } catch (e) { resolve(null); }
        });
        client.subscribe(topic, { qos: 0 });
    });
}

/* ---------- فك وتحقّق ---------- */
async function decodeState(pack, targets) {
    if (!pack || !pack.i || !pack.c || !targets || !targets.key) return null;
    const env = await openObj(pack, targets.key);
    if (!env || env.t !== 'state' || !env.body || !env.body.host || !env.body.host.raw) return null;
    if (!env.by || env.by !== env.body.host.id) return null;
    const idOfRaw = (await sha256hex(env.body.host.raw)).slice(0, 12);
    if (idOfRaw !== env.body.host.id) return null;
    if (!(await verifyEnvelope(env, env.body.host.raw))) return null;
    return env.body;
}

async function onRoomPayload(payload) {
    if (!payload) {
        if (room && role === 'guest') {
            detachRoom();
            room = null; state = null; role = 'none';
            toast('الغرفة اتقفلت', 4000);
            backToMenu();
        }
        return;
    }
    if (!room) return;
    let pack;
    try { pack = JSON.parse(payload); } catch (e) { return; }
    const body = await decodeState(pack, room);
    if (body) applyState(body);
}
async function onIntentPayload(payload) {
    if (!room || !payload) return;
    let pack;
    try { pack = JSON.parse(payload); } catch (e) { return; }
    const env = await openObj(pack, room.key);
    if (!env || env.t !== 'intent' || !env.body) return;
    const raw = pubFor(env.by, env.body);
    if (!raw) return;
    const idOfRaw = (await sha256hex(raw)).slice(0, 12);
    if (idOfRaw !== env.by) return;
    if (!(await verifyEnvelope(env, raw))) return;
    if (nowMs() - env.ts > 20000) return;
    const key = env.by + '|' + env.ts + '|' + (env.body.kind || '');
    if (seenIntents.has(key)) return;
    seenIntents.add(key);
    if (seenIntents.size > 400) seenIntents = new Set();
    if (env.body.kind === 'handover') {
        if (role === 'guest' && state && state.host && state.host.id === env.by) takeOverAsHost();
        return;
    }
    if (role !== 'host') return;
    hostHandleIntent(env.by, raw, env.body);
}

/* ---------- نشر الحالة ---------- */
async function publishState() {
    if (!room || !state || role !== 'host' || !client || !client.connected) return;
    state.hb = nowMs();
    state.updatedAt = state.hb;
    state.epoch = myEpoch;
    state.seq = (state.seq || 0) + 1;
    const env = await signEnvelope('state', state);
    const sealed = await sealObj(env, room.key);
    pub(room.topic, sealed, true);
    lastStateAt = nowMs();
}

const countedRounds = new Set();
function countRoundResult(st) {
    if (!st || !st.winner) return;
    const key = String(st.round) + ':' + String(st.winner);
    if (countedRounds.has(key)) return;
    countedRounds.add(key);
    if (st.winner === 'tie') return;
    const mySym = role === 'host' ? (st.host && st.host.sym) : (role === 'guest' ? (st.guest && st.guest.sym) : null);
    if (mySym && st.winner === mySym) {
        recordOnlineWin();
        soundWin(true);
        triggerConfetti();
    } else if (mySym) {
        soundWin(false);
    }
}

function applyState(next) {
    if (!room) return;
    lastStateAt = nowMs();
    if (role === 'host' && next.host && next.host.id !== ME.id) {
        if (next.epoch > myEpoch) {
            detachRoom();
            room = null; state = null; role = 'none';
            toast('الهوست اتغير، ارجع للقائمة وادخل تاني', 5000);
            backToMenu();
            return;
        }
        return;
    }
    state = next;
    myEpoch = Math.max(myEpoch, next.epoch || 0);
    if (next.host && next.host.id === ME.id) role = 'host';
    else if (next.guest && next.guest.id === ME.id) role = 'guest';
    else role = 'spectator';
    if (room.isPublic) lobby.set(next.id, next);
    if (role === 'guest') joinedOnce = true;
    if (joinedOnce && role === 'spectator' && !next.guest) {
        detachRoom();
        room = null; state = null; role = 'none'; joinedOnce = false;
        toast('اتشالت من الغرفة لأن وقتك خلص من غير ما تلعب', 6000);
        backToMenu();
        return;
    }
    countRoundResult(next);
    renderOnline();
}

/* ---------- منطق الهوست ---------- */
function hostHandleIntent(byId, raw, body) {
    if (!state || !room) return;
    const kind = body.kind;
    const isHost = state.host && state.host.id === byId;
    const isGuest = state.guest && state.guest.id === byId;

    if (kind === 'join') {
        if (isHost) return;
        if (state.guest && state.guest.id !== byId) {
            return;
        }
        const name = cleanText(body.name, 16) || 'لاعب';
        const wantSym = state.host.sym === 'X' ? 'O' : 'X';
        state.guest = { id: byId, name: name, sym: wantSym, raw: raw };
        state.active = true;
        state.board = ['', '', '', '', '', '', '', '', ''];
        state.turn = 'X';
        state.winner = null; state.winIndex = null;
        state.deadline = nowMs() + TURN_MS;
        state.chat = [];
        state.round = (state.round || 0) + 1;
        publishState();
        return;
    }
    if (!isHost && !isGuest) return;

    if (kind === 'move') {
        if (!state.active || !state.guest) return;
        const sym = isHost ? state.host.sym : state.guest.sym;
        if (state.turn !== sym) return;
        const i = body.i;
        if (typeof i !== 'number' || i < 0 || i > 8) return;
        if (body.round !== state.round) return;
        if (state.board[i]) return;
        hostApplyMove(i, sym);
        return;
    }
    if (kind === 'chat') {
        const text = cleanText(body.text, 120);
        if (!text) return;
        const who = isHost ? state.host : state.guest;
        state.chat = (state.chat || []).concat([{ by: who.id, name: who.name, text: text, ts: nowMs() }]).slice(-MAX_CHAT);
        publishState();
        return;
    }
    if (kind === 'swap') {
        if (!state.guest) return;
        if (body.action === 'request') {
            if (state.swap && state.swap.state === 'pending') return;
            state.swap = { from: isHost ? 'host' : 'guest', state: 'pending' };
            publishState();
        } else if (body.action === 'accept' || body.action === 'reject') {
            if (!state.swap || state.swap.state !== 'pending') return;
            const requester = state.swap.from === 'host' ? state.host.id : state.guest.id;
            if (requester === byId) return;
            if (body.action === 'accept') {
                const hs = state.host.sym;
                state.host.sym = state.guest.sym;
                state.guest.sym = hs;
                state.board = ['', '', '', '', '', '', '', '', ''];
                state.turn = 'X';
                state.winner = null; state.winIndex = null;
                state.active = true;
                state.deadline = nowMs() + TURN_MS;
                state.round = (state.round || 0) + 1;
            }
            state.swap = null;
            publishState();
        }
        return;
    }
    if (kind === 'leave') {
        if (isGuest) {
            state.guest = null;
            state.active = false;
            state.board = ['', '', '', '', '', '', '', '', ''];
            state.turn = 'X';
            state.winner = null; state.winIndex = null;
            state.deadline = 0;
            state.swap = null;
            state.chat = [];
            publishState();
        }
        return;
    }
}

function hostApplyMove(i, sym) {
    state.board[i] = sym;
    const win = checkWin(state.board);
    if (win !== null) {
        endRound(sym, win);
    } else if (state.board.indexOf('') === -1) {
        endRound('tie', null);
    } else {
        state.turn = sym === 'X' ? 'O' : 'X';
        state.deadline = nowMs() + TURN_MS;
        publishState();
    }
}
function endRound(winner, winIndex) {
    state.winner = winner;
    state.winIndex = winIndex;
    state.active = false;
    state.deadline = 0;
    if (winner === 'tie') state.scores.ties++;
    else if (winner === state.host.sym) state.scores.host++;
    else state.scores.guest++;
    publishState();
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!state || !state.guest) return;
        state.board = ['', '', '', '', '', '', '', '', ''];
        state.turn = 'X';
        state.winner = null; state.winIndex = null;
        state.active = true;
        state.deadline = nowMs() + TURN_MS;
        state.round = (state.round || 0) + 1;
        publishState();
    }, 2800);
}
function startHostLoop() {
    stopHostLoop();
    hostTimer = setInterval(() => {
        if (!room || role !== 'host' || !state) return;
        const t = nowMs();
        if (state.active && state.deadline && t > state.deadline) {
            hostTimeout();
        }
        if (t - lastStateAt > PUBLISH_EVERY_MS) publishState();
    }, 500);
}
function stopHostLoop() { if (hostTimer) { clearInterval(hostTimer); hostTimer = null; } }

async function hostTimeout() {
    if (!state || !state.guest) return;
    const idleIsHost = state.turn === state.host.sym;
    const idleName = idleIsHost ? state.host.name : state.guest.name;
    if (idleIsHost) {
        state.lastEvent = { kind: 'removed', name: idleName, ts: nowMs() };
        await publishState();
        await sendIntent({ kind: 'handover' });
        detachRoom();
        room = null; state = null; role = 'none'; joinedOnce = false;
        toast('خرجت من الغرفة لأن وقتك خلص من غير ما تلعب', 6000);
        backToMenu();
    } else {
        state.guest = null;
        state.active = false;
        state.board = ['', '', '', '', '', '', '', '', ''];
        state.turn = 'X';
        state.winner = null;
        state.winIndex = null;
        state.deadline = 0;
        state.swap = null;
        state.chat = [];
        state.lastEvent = { kind: 'removed', name: idleName, ts: nowMs() };
        await publishState();
        toast('المنافس اتشال من الغرفة لأن وقته خلص', 6000);
        renderOnline();
    }
}

function startGuestLoop() {
    stopGuestLoop();
    guestTimer = setInterval(() => {
        if (!room || role !== 'guest' || !state) return;
        if (nowMs() - lastStateAt > TAKEOVER_AFTER_MS) takeOverAsHost();
    }, 700);
}
function stopGuestLoop() { if (guestTimer) { clearInterval(guestTimer); guestTimer = null; } }

async function takeOverAsHost() {
    if (!state || !state.guest || role !== 'guest') return;
    const g = state.guest;
    const oldEpoch = state.epoch || 1;
    role = 'host';
    myEpoch = oldEpoch + 1;
    state.epoch = myEpoch;
    state.host = { id: g.id, name: g.name, sym: g.sym, raw: g.raw };
    state.guest = null;
    state.active = false;
    state.board = ['', '', '', '', '', '', '', '', ''];
    state.turn = 'X';
    state.winner = null; state.winIndex = null;
    state.deadline = 0;
    state.swap = null;
    state.chat = [];
    lastStateAt = nowMs();
    await publishState();
    renderOnline();
    const ev = state && state.lastEvent;
    if (ev && ev.kind === 'removed' && (nowMs() - ev.ts) < 30000) {
        setStatus('اتشال ' + ev.name + ' بسبب الخمول ⏱️ — الغرفة بقت بتاعتك 👑 وفي انتظار لاعب تاني');
    } else {
        setStatus('صاحب الغرفة خرج، بقت الغرفة بتاعتك 👑 في انتظار لاعب تاني...');
    }
}

/* ---------- انضمام ---------- */
async function joinRoomById(rawId) {
    syncNameFromInput();
    if (!ME.name) { toast('اكتب اسمك الأول'); return; }
    const parsed = (rawId && typeof rawId === 'object') ? rawId : parseRoomInput(rawId);
    if (!parsed) { toast('الكود مش صح'); return; }
    const c = await ensureClient();
    if (!c) return;
    const targets = await roomTargets(parsed.id, parsed.secret, parsed.isPublic);
    targets.key = await deriveKey(targets.secret);
    let env = await readRetained(targets.topic, 2500);
    if (!env) env = await readRetained(targets.topic, 2500);
    if (!env) { toast('الغرفة مش موجودة أو اتقفلت'); return; }
    const st = await decodeState(env, targets);
    if (!st) { toast('مش قادر أقرا الغرفة'); return; }
    if (st.guest && st.guest.id !== ME.id) { toast('الغرفة مليانة'); return; }

    room = { id: parsed.id, secret: parsed.secret, topic: targets.topic, key: targets.key, isPublic: parsed.isPublic };
    state = st;
    joinedOnce = false;
    role = st.host && st.host.id === ME.id ? 'host' : 'guest';
    myEpoch = st.epoch || 1;
    lastStateAt = nowMs();
    attachRoom();
    openGameScreen();
    renderOnline();
    setStatus('بدخل الغرفة...');
    await sendIntent({ kind: 'join', name: ME.name, raw: ME.raw });
    setTimeout(() => {
        if (role === 'guest' && state && (!state.guest || state.guest.id !== ME.id)) {
            if (state.guest) { toast('الغرفة مليانة'); backToMenu(); }
            else { toast('صاحب الغرفة مش موجود دلوقتي'); backToMenu(); }
        }
    }, 5000);
}
function parseRoomInput(text) {
    let v = String(text || '').trim();
    if (!v) return null;
    if (v.indexOf('http') === 0) {
        try {
            const u = new URL(v);
            const rid = u.searchParams.get('room') || '';
            const k = u.searchParams.get('k') || '';
            return normRoom(rid, k);
        } catch (e) { return null; }
    }
    return normRoom(v, '');
}
function normRoom(id, secret) {
    const clean = String(id || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length < 4 || clean.length > 12) return null;
    const sec = String(secret || '').replace(/[^a-zA-Z0-9]/g, '');
    if (sec) return { id: clean, secret: sec, isPublic: false };
    return { id: clean, secret: '', isPublic: true };
}

/* ---------- إرسال ---------- */
async function sendIntent(body) {
    if (!room) return;
    const env = await signEnvelope('intent', body);
    const sealed = await sealObj(env, room.key);
    pub(room.topic + '/in', sealed, false);
}

/* ---------- مغادرة ---------- */
async function leaveRoom() {
    if (!room) { backToMenu(); return; }
    if (role === 'host') {
        if (state && state.guest) {
            await sendIntent({ kind: 'handover' });
        } else {
            clearRetained(room.topic);
        }
    } else if (role === 'guest') {
        await sendIntent({ kind: 'leave' });
    }
    detachRoom();
    room = null; state = null; role = 'none';
    backToMenu();
}

/* =========================================================
   واجهة اللعبة والمنطق المحلي والذكاء الاصطناعي
   ========================================================= */
const WIN_LINES = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6]
];
const LINE_COORDS = [
    [4, 16.6, 96, 16.6], [4, 50, 96, 50], [4, 83.4, 96, 83.4],
    [16.6, 4, 16.6, 96], [50, 4, 50, 96], [83.4, 4, 83.4, 96],
    [6, 6, 94, 94], [94, 6, 6, 94]
];

let gameMode = 'pvp';
let aiLevel = 'medium';
let userSymbol = 'X';
let aiSymbol = 'O';
let isPublicRoom = true;
let boardState = ['', '', '', '', '', '', '', '', ''];
let currentPlayer = 'X';
let isGameActive = false;
let p1Name = 'اللاعب 1';
let p2Name = 'اللاعب 2';
let scores = { p1: 0, p2: 0, ties: 0 };
let aiStreak = 0;
let aiStats = { easy: { name: '', count: 0 }, medium: { name: '', count: 0 }, hard: { name: '', count: 0 } };
let myAI = { easy: false, medium: false, hard: false };
let myWins = 0;
let lb = new Map();
let localRestartTimer = null;

function checkWin(b) {
    for (let i = 0; i < WIN_LINES.length; i++) {
        const l = WIN_LINES[i];
        if (b[l[0]] && b[l[0]] === b[l[1]] && b[l[0]] === b[l[2]]) return i;
    }
    return null;
}

/* ---------- أصوات ---------- */
let audioCtx = null;
function getAudio() {
    if (!audioCtx) {
        try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { audioCtx = null; }
    }
    return audioCtx;
}
function playSound(type) {
    const ctx = getAudio();
    if (!ctx) return;
    try {
        if (ctx.state === 'suspended') ctx.resume();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        if (type === 'click') {
            osc.frequency.setValueAtTime(420, ctx.currentTime);
            gain.gain.setValueAtTime(0.08, ctx.currentTime);
            osc.start(); osc.stop(ctx.currentTime + 0.07);
        } else if (type === 'win') {
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(523.25, ctx.currentTime);
            osc.frequency.setValueAtTime(659.25, ctx.currentTime + 0.1);
            osc.frequency.setValueAtTime(783.99, ctx.currentTime + 0.2);
            gain.gain.setValueAtTime(0.16, ctx.currentTime);
            osc.start(); osc.stop(ctx.currentTime + 0.4);
        } else if (type === 'lose') {
            osc.type = 'sawtooth';
            osc.frequency.setValueAtTime(220, ctx.currentTime);
            osc.frequency.setValueAtTime(140, ctx.currentTime + 0.16);
            gain.gain.setValueAtTime(0.14, ctx.currentTime);
            osc.start(); osc.stop(ctx.currentTime + 0.3);
        }
    } catch (e) { /* ignore */ }
}
function soundWin(mine) { playSound(mine ? 'win' : 'lose'); }
function triggerConfetti() {
    if (typeof confetti === 'function') confetti({ particleCount: 80, spread: 70, origin: { y: 0.6 } });
}

/* ---------- رسم اللوحة ---------- */
function renderBoard(b, winIndex) {
    const cells = document.querySelectorAll('.cell');
    cells.forEach((cell, i) => {
        const v = b[i] || '';
        cell.textContent = v;
        cell.className = 'cell' + (v ? ' ' + v.toLowerCase() : '');
    });
    const line = $('winningLine');
    if (line) {
        if (winIndex !== null && winIndex !== undefined && LINE_COORDS[winIndex]) {
            const c = LINE_COORDS[winIndex];
            line.setAttribute('x1', c[0]); line.setAttribute('y1', c[1]);
            line.setAttribute('x2', c[2]); line.setAttribute('y2', c[3]);
            line.style.opacity = '1';
        } else {
            line.style.opacity = '0';
        }
    }
}
function setStatus(text) { const el = $('status'); if (el) el.textContent = text || ''; }

/* ---------- شاشة اللعبة ---------- */
function openGameScreen() {
    $('setup-screen').classList.add('hidden');
    $('game-screen').classList.remove('hidden');
    const online = gameMode === 'online';
    $('room-display').classList.toggle('hidden', !online);
    $('room-actions').classList.toggle('hidden', !online);
    $('timer-box').classList.toggle('hidden', !online);
    $('chat-container').classList.toggle('hidden', !online);
    $('btn-swap-request').classList.toggle('hidden', !online);
    $('swap-banner').classList.add('hidden');
}
function backToMenu() {
    if (localRestartTimer) { clearTimeout(localRestartTimer); localRestartTimer = null; }
    $('game-screen').classList.add('hidden');
    $('setup-screen').classList.remove('hidden');
    renderBoard(['', '', '', '', '', '', '', '', ''], null);
    renderLobby();
}

/* ---------- رسم الغرفة الأونلاين ---------- */
function renderOnline() {
    if (gameMode !== 'online' || !room || !state) return;
    const st = state;
    const isHost = role === 'host';
    const meSide = isHost ? 'host' : 'guest';
    const other = isHost ? st.guest : st.host;
    const meInfo = isHost ? st.host : st.guest;

    const codeEl = $('current-room-code');
    if (codeEl) codeEl.textContent = room.id + (room.isPublic ? '' : ' 🔒');
    const badge = $('room-role-badge');
    if (badge) badge.textContent = isHost ? '👑 هوست' : 'لاعب';

    const nameP1 = $('name-p1');
    const nameP2 = $('name-p2');
    const hostSym = st.host ? st.host.sym : 'X';
    const guestSym = st.guest ? st.guest.sym : (hostSym === 'X' ? 'O' : 'X');
    if (nameP1) nameP1.textContent = (st.host ? st.host.name : '—') + ' (' + hostSym + ')';
    if (nameP2) nameP2.textContent = (st.guest ? st.guest.name : 'في الانتظار...') + (st.guest ? ' (' + guestSym + ')' : '');

    const s = st.scores || { host: 0, guest: 0, ties: 0 };
    const myScore = meSide === 'host' ? s.host : s.guest;
    const otherScore = meSide === 'host' ? s.guest : s.host;
    if ($('score-p1')) $('score-p1').textContent = s.host;
    if ($('score-p2')) $('score-p2').textContent = s.guest;
    if ($('score-ties')) $('score-ties').textContent = s.ties;

    renderBoard(st.board || ['', '', '', '', '', '', '', '', ''], st.winner ? st.winIndex : null);

    const boxP1 = $('box-p1'), boxP2 = $('box-p2');
    if (boxP1 && boxP2) {
        const myTurn = st.active && st.turn === (meInfo ? meInfo.sym : '');
        boxP1.classList.toggle('active', myTurn && meSide === 'host');
        boxP2.classList.toggle('active', myTurn && meSide === 'guest');
    }

    if (!st.guest) {
        const ev = st.lastEvent;
        if (ev && ev.kind === 'removed' && (nowMs() - ev.ts) < 25000) {
            setStatus('اتشال ' + ev.name + ' بسبب الخمول ⏱️ — الغرفة مفتوحة للاعب تاني');
        } else {
            setStatus('في انتظار انضمام اللاعب الثاني... ⏳');
        }
    } else if (st.winner) {
        if (st.winner === 'tie') setStatus('🤝 تعادل! جولة جديدة بعد لحظات...');
        else {
            const wName = st.winner === st.host.sym ? st.host.name : st.guest.name;
            setStatus('🎉 الفائز: ' + wName);
        }
    } else if (st.active) {
        const myTurn2 = st.turn === (meInfo ? meInfo.sym : '');
        setStatus(myTurn2 ? 'دورك الآن 🎯' : 'دور المنافس ⏳');
    } else {
        setStatus('استعد...');
    }

    const swap = $('swap-banner');
    if (swap) {
        const show = st.swap && st.swap.state === 'pending' && st.swap.from !== meSide;
        swap.classList.toggle('hidden', !show);
    }
    renderChat(st.chat || []);
    renderTimer();
}
function renderTimer() {
    const box = $('timer-box');
    const out = $('timer-count');
    if (!box || !out) return;
    if (gameMode !== 'online' || !state || !state.active || !state.deadline) {
        out.textContent = '—';
        box.classList.remove('low');
        return;
    }
    const left = Math.max(0, Math.ceil((state.deadline - nowMs()) / 1000));
    out.textContent = String(left);
    box.classList.toggle('low', left <= 5);
}
function renderChat(list) {
    const wrap = $('chat-messages');
    if (!wrap) return;
    wrap.innerHTML = '';
    const last = list.slice(-8);
    last.forEach((m) => {
        const div = document.createElement('div');
        const mine = (role === 'host' && state && state.host && m.by === state.host.id) || (role === 'guest' && state && state.guest && m.by === state.guest.id);
        div.className = 'chat-msg' + (mine ? ' me' : '');
        div.textContent = (m.name || 'لاعب') + ': ' + (m.text || '');
        wrap.appendChild(div);
    });
    wrap.scrollTop = wrap.scrollHeight;
}

/* ---------- اللعب المحلي والذكاء الاصطناعي ---------- */
function startLocalGame() {
    p1Name = cleanText($('p1-input').value, 16) || 'اللاعب 1';
    p2Name = gameMode === 'ai' ? 'Zenith' : (cleanText($('p2-input').value, 16) || 'اللاعب 2');
    saveName(p1Name);
    aiSymbol = userSymbol === 'X' ? 'O' : 'X';
    scores = { p1: 0, p2: 0, ties: 0 };
    aiStreak = 0;
    boardState = ['', '', '', '', '', '', '', '', ''];
    currentPlayer = 'X';
    isGameActive = true;
    if ($('name-p1')) $('name-p1').textContent = p1Name + ' (' + userSymbol + ')';
    if ($('name-p2')) $('name-p2').textContent = p2Name + ' (' + aiSymbol + ')';
    updateScoreUI();
    openGameScreen();
    renderBoard(boardState, null);
    updateTurnUI();
    if (gameMode === 'ai' && aiSymbol === 'X') {
        isGameActive = false;
        setTimeout(makeAiMove, 400);
    }
}
function updateScoreUI() {
    if ($('score-p1')) $('score-p1').textContent = scores.p1;
    if ($('score-p2')) $('score-p2').textContent = scores.p2;
    if ($('score-ties')) $('score-ties').textContent = scores.ties;
}
function updateTurnUI() {
    if (currentPlayer === userSymbol) {
        setStatus('دور: ' + p1Name);
        if ($('box-p1')) $('box-p1').classList.add('active');
        if ($('box-p2')) $('box-p2').classList.remove('active');
    } else {
        setStatus('دور: ' + p2Name);
        if ($('box-p2')) $('box-p2').classList.add('active');
        if ($('box-p1')) $('box-p1').classList.remove('active');
    }
}
function localMove(i) {
    if (!isGameActive || boardState[i]) return;
    boardState[i] = currentPlayer;
    playSound('click');
    renderBoard(boardState, null);
    const win = checkWin(boardState);
    if (win !== null) {
        const winnerSym = boardState[WIN_LINES[win][0]];
        renderBoard(boardState, win);
        isGameActive = false;
        const iWon = winnerSym === userSymbol;
        if (iWon) { scores.p1++; soundWin(true); triggerConfetti(); } else { scores.p2++; soundWin(false); }
        setStatus('🎉 الفائز: ' + (iWon ? p1Name : p2Name));
        updateScoreUI();
        if (gameMode === 'ai') {
            if (iWon) { aiStreak++; markAiLevel(aiLevel); saveAiStat(p1Name, aiStreak); } else aiStreak = 0;
        }
        localRestartTimer = setTimeout(startLocalRound, 2800);
        return;
    }
    if (boardState.indexOf('') === -1) {
        scores.ties++;
        updateScoreUI();
        isGameActive = false;
        setStatus('🤝 تعادل! جولة جديدة بعد لحظات...');
        if (gameMode === 'ai') aiStreak = 0;
        localRestartTimer = setTimeout(startLocalRound, 2800);
        return;
    }
    currentPlayer = currentPlayer === 'X' ? 'O' : 'X';
    updateTurnUI();
    if (gameMode === 'ai' && currentPlayer === aiSymbol) {
        isGameActive = false;
        setTimeout(makeAiMove, 320);
    }
}
function startLocalRound() {
    localRestartTimer = null;
    boardState = ['', '', '', '', '', '', '', '', ''];
    currentPlayer = 'X';
    isGameActive = true;
    renderBoard(boardState, null);
    updateTurnUI();
    if (gameMode === 'ai' && aiSymbol === 'X') {
        isGameActive = false;
        setTimeout(makeAiMove, 400);
    }
}
function makeAiMove() {
    if (gameMode !== 'ai' || currentPlayer !== aiSymbol) return;
    let move = -1;
    if (aiLevel === 'easy') move = randomAiMove();
    else if (aiLevel === 'medium') move = Math.random() > 0.5 ? bestAiMove() : randomAiMove();
    else move = Math.random() < 0.1 ? randomAiMove() : bestAiMove();
    if (move < 0) return;
    isGameActive = true;
    localMove(move);
}
function randomAiMove() {
    const free = [];
    for (let i = 0; i < 9; i++) if (!boardState[i]) free.push(i);
    return free.length ? free[Math.floor(Math.random() * free.length)] : -1;
}
function bestAiMove() {
    let best = -Infinity, move = -1;
    for (let i = 0; i < 9; i++) {
        if (boardState[i]) continue;
        boardState[i] = aiSymbol;
        const score = minimax(boardState, 0, false);
        boardState[i] = '';
        if (score > best) { best = score; move = i; }
    }
    return move;
}
function evaluateBoard(b) {
    const w = checkWin(b);
    if (w !== null) return b[WIN_LINES[w][0]];
    return b.indexOf('') === -1 ? 'tie' : null;
}
function minimax(b, depth, maximizing) {
    const r = evaluateBoard(b);
    if (r === aiSymbol) return 10 - depth;
    if (r === userSymbol) return depth - 10;
    if (r === 'tie') return 0;
    if (maximizing) {
        let best = -Infinity;
        for (let i = 0; i < 9; i++) {
            if (b[i]) continue;
            b[i] = aiSymbol;
            best = Math.max(best, minimax(b, depth + 1, false));
            b[i] = '';
        }
        return best;
    }
    let best = Infinity;
    for (let i = 0; i < 9; i++) {
        if (b[i]) continue;
        b[i] = userSymbol;
        best = Math.min(best, minimax(b, depth + 1, true));
        b[i] = '';
    }
    return best;
}
function saveAiStat(name, streak) {
    if (!aiStats[aiLevel]) return;
    if (streak > (aiStats[aiLevel].count || 0)) {
        aiStats[aiLevel] = { name: name, count: streak };
        try { localStorage.setItem('xo3.aistats', JSON.stringify(aiStats)); } catch (e) { /* ignore */ }
        renderAiStats();
    }
}

/* ---------- لوحة النتائج ---------- */
function loadProgress() {
    try { const a = JSON.parse(localStorage.getItem(LS.ai) || 'null'); if (a) myAI = { easy: !!a.easy, medium: !!a.medium, hard: !!a.hard }; } catch (e) { /* ignore */ }
    try { myWins = parseInt(localStorage.getItem(LS.wins) || '0', 10) || 0; } catch (e) { myWins = 0; }
    try { const s = JSON.parse(localStorage.getItem('xo3.aistats') || 'null'); if (s) aiStats = s; } catch (e) { /* ignore */ }
}
function saveProgress() {
    try {
        localStorage.setItem(LS.ai, JSON.stringify(myAI));
        localStorage.setItem(LS.wins, String(myWins));
    } catch (e) { /* ignore */ }
}
function aiAllBeaten() { return myAI.easy && myAI.medium && myAI.hard; }
function markAiLevel(level) {
    if (!level || myAI[level]) { if (aiAllBeaten()) publishLeaderboard(); return; }
    myAI[level] = true;
    saveProgress();
    renderAiStats();
    if (aiAllBeaten()) {
        toast('🏅 كسبت الكمبيوتر في التلات مستويات! النتيجة اتسجلت في لوحة الشرف', 5000);
        triggerConfetti();
    }
    publishLeaderboard();
}
function recordOnlineWin() {
    myWins += 1;
    saveProgress();
    publishLeaderboard();
}
async function publishLeaderboard() {
    if (!ME || !ME.name) return;
    await ensureClient();
    if (!client || !client.connected) return;
    const body = {
        name: ME.name,
        ai: { easy: !!myAI.easy, medium: !!myAI.medium, hard: !!myAI.hard },
        wins: myWins,
        raw: ME.raw,
        ts: nowMs()
    };
    const sig = await signStr(JSON.stringify(['lb', ME.id, body]));
    pub(NS + '/lb/' + ME.id, { t: 'lb', by: ME.id, body: body, sig: sig }, true);
}
async function onLeaderboardPayload(payload) {
    let env;
    try { env = JSON.parse(payload); } catch (e) { return; }
    if (!env || env.t !== 'lb' || !env.body || !env.body.raw || !env.sig) return;
    const id = (await sha256hex(env.body.raw)).slice(0, 12);
    if (id !== env.by) return;
    if (!(await verifyStr(env.body.raw, JSON.stringify(['lb', env.by, env.body]), env.sig))) return;
    const prev = lb.get(env.by);
    if (prev && (prev.body.ts || 0) > (env.body.ts || 0)) return;
    lb.set(env.by, env);
    renderBoards();
}
function renderBoards() {
    const aiWrap = $('board-ai');
    const winWrap = $('board-online');
    if (!aiWrap || !winWrap) return;
    const all = Array.from(lb.values()).map((e) => e.body);
    const aiDone = all.filter((b) => b.ai && b.ai.easy && b.ai.medium && b.ai.hard)
        .sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const wins = all.filter((b) => (b.wins || 0) > 0).sort((a, b) => (b.wins || 0) - (a.wins || 0)).slice(0, 10);

    aiWrap.innerHTML = '';
    if (!aiDone.length) {
        aiWrap.innerHTML = '<div class="empty-note">لسه محدش كسب التلات مستويات.</div>';
    } else {
        aiDone.slice(0, 10).forEach((b, i) => {
            const row = document.createElement('div');
            row.className = 'board-row';
            const r = document.createElement('span'); r.className = 'rank'; r.textContent = '#' + (i + 1);
            const w = document.createElement('span'); w.className = 'who'; w.textContent = b.name || 'لاعب';
            const v = document.createElement('span'); v.className = 'val'; v.textContent = '🌱⚡🧠';
            row.appendChild(r); row.appendChild(w); row.appendChild(v);
            aiWrap.appendChild(row);
        });
    }
    winWrap.innerHTML = '';
    if (!wins.length) {
        winWrap.innerHTML = '<div class="empty-note">لسه مفيش نتائج أونلاين.</div>';
    } else {
        wins.forEach((b, i) => {
            const row = document.createElement('div');
            row.className = 'board-row';
            const r = document.createElement('span'); r.className = 'rank'; r.textContent = '#' + (i + 1);
            const w = document.createElement('span'); w.className = 'who'; w.textContent = b.name || 'لاعب';
            const v = document.createElement('span'); v.className = 'val'; v.textContent = (b.wins || 0) + ' فوز';
            row.appendChild(r); row.appendChild(w); row.appendChild(v);
            winWrap.appendChild(row);
        });
    }
}

/* ---------- اللوبي ---------- */
async function onLobbyState(payload, topic) {
    const parts = String(topic || '').split('/');
    const id = parts[parts.length - 1] || '';
    if (!id) return;
    if (!payload) {
        lobby.delete(id);
        renderLobby();
        return;
    }
    let pack;
    try { pack = JSON.parse(payload); } catch (e) { return; }
    const targets = await roomTargets(id, '', true);
    targets.key = await deriveKey(targets.secret);
    const st = await decodeState(pack, targets);
    if (!st || !st.isPublic || st.id !== id) return;
    if (!freshState(st)) {
        if (!st.guest) clearRetained(targets.topic);
        lobby.delete(id);
    } else {
        lobby.set(id, st);
    }
    renderLobby();
}

function renderLobby() {
    const wrap = $('public-rooms-list');
    if (!wrap) return;
    const open = Array.from(lobby.values())
        .filter((st) => freshState(st) && !st.guest && (!room || st.id !== room.id))
        .sort((a, b) => (b.hb || 0) - (a.hb || 0));
    wrap.innerHTML = '';
    if (!open.length) {
        wrap.innerHTML = '<div class="empty-note">لا توجد غرف عامة متاحة حالياً</div>';
        return;
    }
    open.forEach((st) => {
        const row = document.createElement('div');
        row.className = 'room-item';
        const info = document.createElement('div');
        info.className = 'room-name';
        const strong = document.createElement('strong');
        strong.textContent = 'غرفة #' + st.id;
        const who = document.createElement('span');
        who.style.fontSize = '0.75rem';
        who.style.color = '#aaa';
        who.textContent = ' (' + (st.host ? st.host.name : '') + ')';
        info.appendChild(strong); info.appendChild(who);
        const right = document.createElement('div');
        right.style.display = 'flex';
        right.style.alignItems = 'center';
        right.style.gap = '8px';
        const badge = document.createElement('span');
        badge.className = 'room-badge badge-open';
        badge.textContent = '1/2';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-join-sm';
        btn.textContent = 'انضمام';
        btn.addEventListener('click', () => joinRoomById(st.id));
        right.appendChild(badge); right.appendChild(btn);
        row.appendChild(info); row.appendChild(right);
        wrap.appendChild(row);
    });
}

/* ---------- عناصر الواجهة ---------- */
function renderAiStats() {
    const map = [['easy', 'stat-easy-name', 'stat-easy-count'], ['medium', 'stat-med-name', 'stat-med-count'], ['hard', 'stat-hard-name', 'stat-hard-count']];
    map.forEach(([lvl, nameId, countId]) => {
        const d = aiStats[lvl] || { name: '', count: 0 };
        if ($(nameId)) $(nameId).textContent = d.name || 'لا يوجد';
        if ($(countId)) $(countId).textContent = (d.count || 0) + ' انتصارات';
    });
    const badge = $('ai-badge');
    if (badge) badge.classList.toggle('hidden', !aiAllBeaten());
}

function selectMode(mode) {
    gameMode = mode;
    ['pvp', 'ai', 'online'].forEach((m) => {
        const b = $('btn-' + m);
        if (b) b.classList.toggle('active', m === mode);
    });
    $('online-options').classList.toggle('hidden', mode !== 'online');
    $('local-options').classList.toggle('hidden', mode === 'online');
    $('ai-level-group').classList.toggle('hidden', mode !== 'ai');
    $('main-ai-stats').classList.toggle('hidden', mode !== 'ai');
    if (mode === 'ai') {
        const p2 = $('p2-input');
        if (p2) { p2.value = 'Zenith'; p2.disabled = true; }
    } else {
        const p2 = $('p2-input');
        if (p2) { p2.disabled = false; if (p2.value === 'Zenith') p2.value = 'اللاعب 2'; }
    }
}
function setAiLevel(lvl) {
    aiLevel = lvl;
    ['easy', 'medium', 'hard'].forEach((l) => {
        const b = $('lvl-' + l + '-btn');
        if (b) b.classList.toggle('active', l === lvl);
    });
}
function selectSymbol(sym) {
    userSymbol = sym;
    aiSymbol = sym === 'X' ? 'O' : 'X';
    const bx = $('sym-x-btn'), bo = $('sym-o-btn');
    if (bx) bx.className = 'toggle-btn' + (sym === 'X' ? ' active-x' : '');
    if (bo) bo.className = 'toggle-btn' + (sym === 'O' ? ' active-o' : '');
}
function setRoomVisibility(isPublic) {
    isPublicRoom = isPublic;
    const bp = $('room-public-btn'), bv = $('room-private-btn');
    if (bp) bp.classList.toggle('active', isPublic);
    if (bv) bv.classList.toggle('active', !isPublic);
}

function roomShareUrl() {
    if (!room) return '';
    const base = location.origin + location.pathname;
    return base + '?room=' + encodeURIComponent(room.id) + (room.isPublic ? '' : '&k=' + encodeURIComponent(room.secret));
}
async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        toast('اتنسخ ✅');
    } catch (e) {
        toast('انسخ الرابط ده: ' + text, 8000);
    }
}
function shareRoom() {
    const url = roomShareUrl();
    if (navigator.share) {
        navigator.share({ title: 'لعبة X-O أونلاين', text: 'تعال العب معايا X-O في الغرفة #' + (room ? room.id : ''), url: url }).catch(() => { /* اتلغى */ });
    } else {
        copyText(url);
    }
}

function onCellClick(e) {
    const i = Number(e.currentTarget.getAttribute('data-index'));
    if (gameMode === 'online') {
        if (!room || !state || !state.active || !state.guest) return;
        const meInfo = role === 'host' ? state.host : (role === 'guest' ? state.guest : null);
        if (!meInfo || state.turn !== meInfo.sym) return;
        if (state.board[i]) return;
        playSound('click');
        if (role === 'host') hostHandleIntent(ME.id, ME.raw, { kind: 'move', i: i, round: state.round });
        else sendIntent({ kind: 'move', i: i, round: state.round });
        return;
    }
    if (!isGameActive) return;
    if (gameMode === 'ai' && currentPlayer !== userSymbol) return;
    localMove(i);
}
function sendChat(text) {
    const t = cleanText(text, 120);
    if (!t) return;
    if (!room || !state || !state.guest) { toast('مفيش لاعب تاني في الغرفة'); return; }
    if (role === 'host') hostHandleIntent(ME.id, ME.raw, { kind: 'chat', text: t });
    else if (role === 'guest') sendIntent({ kind: 'chat', text: t });
}
function requestSwap() {
    if (!room || !state || !state.guest) return;
    if (state.swap && state.swap.state === 'pending') { toast('في طلب تبديل مفتوح بالفعل'); return; }
    if (role === 'host') hostHandleIntent(ME.id, ME.raw, { kind: 'swap', action: 'request' });
    else sendIntent({ kind: 'swap', action: 'request' });
    toast('تم إرسال طلب تبديل الرموز ⏳');
}
function respondSwap(accept) {
    const action = accept ? 'accept' : 'reject';
    if (role === 'host') hostHandleIntent(ME.id, ME.raw, { kind: 'swap', action: action });
    else sendIntent({ kind: 'swap', action: action });
    $('swap-banner').classList.add('hidden');
}

function wireUi() {
    ['pvp', 'ai', 'online'].forEach((m) => {
        const b = $('btn-' + m);
        if (b) b.addEventListener('click', () => selectMode(m));
    });
    ['easy', 'medium', 'hard'].forEach((l) => {
        const b = $('lvl-' + l + '-btn');
        if (b) b.addEventListener('click', () => setAiLevel(l));
    });
    if ($('sym-x-btn')) $('sym-x-btn').addEventListener('click', () => selectSymbol('X'));
    if ($('sym-o-btn')) $('sym-o-btn').addEventListener('click', () => selectSymbol('O'));
    if ($('room-public-btn')) $('room-public-btn').addEventListener('click', () => setRoomVisibility(true));
    if ($('room-private-btn')) $('room-private-btn').addEventListener('click', () => setRoomVisibility(false));
    if ($('btn-create-room')) $('btn-create-room').addEventListener('click', () => createRoom(isPublicRoom));
    if ($('btn-join-room')) $('btn-join-room').addEventListener('click', () => joinRoomById($('room-input').value));
    if ($('btn-start-local')) $('btn-start-local').addEventListener('click', startLocalGame);
    if ($('btn-share-room')) $('btn-share-room').addEventListener('click', shareRoom);
    if ($('btn-copy-room')) $('btn-copy-room').addEventListener('click', () => copyText(room ? room.id : ''));
    if ($('btn-leave')) $('btn-leave').addEventListener('click', () => leaveRoom());
    if ($('btn-swap-request')) $('btn-swap-request').addEventListener('click', requestSwap);
    if ($('btn-swap-yes')) $('btn-swap-yes').addEventListener('click', () => respondSwap(true));
    if ($('btn-swap-no')) $('btn-swap-no').addEventListener('click', () => respondSwap(false));
    if ($('btn-send-chat')) $('btn-send-chat').addEventListener('click', () => {
        const input = $('chat-input');
        sendChat(input.value);
        input.value = '';
    });
    if ($('chat-input')) $('chat-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); $('btn-send-chat').click(); }
    });
    document.querySelectorAll('.emoji-btn').forEach((b) => {
        b.addEventListener('click', () => sendChat(b.getAttribute('data-emoji')));
    });
    document.querySelectorAll('.cell').forEach((c) => c.addEventListener('click', onCellClick));
    if ($('p1-input')) {
        $('p1-input').addEventListener('change', () => {
            const n = cleanText($('p1-input').value, 16);
            if (n) { saveName(n); publishLeaderboard(); }
        });
    }
    if ($('tab-ai')) $('tab-ai').addEventListener('click', () => {
        $('tab-ai').classList.add('active'); $('tab-online').classList.remove('active');
        $('board-ai').classList.remove('hidden'); $('board-online').classList.add('hidden');
    });
    if ($('tab-online')) $('tab-online').addEventListener('click', () => {
        $('tab-online').classList.add('active'); $('tab-ai').classList.remove('active');
        $('board-online').classList.remove('hidden'); $('board-ai').classList.add('hidden');
    });
    if ($('room-input')) $('room-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); joinRoomById($('room-input').value); }
    });
}

/* ---------- التشغيل ---------- */
async function init() {
    if (typeof mqtt === 'undefined') {
        netStatus('مكتبة الاتصال مش اتحملت. اتأكد من النت واعمل تحديث للصفحة.', false);
        return;
    }
    loadProgress();
    await loadIdentity();
    if ($('p1-input')) $('p1-input').value = ME.name || '';
    renderAiStats();
    renderBoards();
    wireUi();
    selectMode('pvp');
    const c = await ensureClient();
    if (c) {
        subscribe(NS + '/r/+', (payload, topic) => { onLobbyState(payload, topic); });
        subscribe(NS + '/lb/+', (payload) => { onLeaderboardPayload(payload); });
        if (ME.name) publishLeaderboard();
    }
    setInterval(renderTimer, 300);
    setInterval(() => { if (gameMode === 'online') renderOnline(); }, 1000);
    setInterval(renderLobby, 3000);
    const params = new URLSearchParams(location.search);
    const rid = params.get('room');
    const k = params.get('k');
    if (rid) {
        selectMode('online');
        if (!ME.name) {
            saveName('ضيف');
            if ($('p1-input')) $('p1-input').value = ME.name;
            publishLeaderboard();
        }
        joinRoomById({ id: rid.toUpperCase(), secret: k || '', isPublic: !k });
    }
}
document.addEventListener('DOMContentLoaded', init);
