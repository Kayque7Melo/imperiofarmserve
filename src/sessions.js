/**
 * SessionManager — gerencia sessões independentes do Baileys por cliente/estação.
 *
 * Modelo de dados:
 *   Cada sessão é identificada por (clientId, stationId). O clientId isola
 *   completamente os dados de clientes diferentes (multi-tenant).
 *
 * Persistência:
 *   - Com DATABASE_URL configurada, credenciais e chaves ficam no PostgreSQL
 *     (durabilidade real, sobrevive a reinícios/deploys — essencial no Render).
 *   - Sem banco, usa o diretório de arquivos resolvido (com fallback para
 *     /tmp/sessions), útil apenas em desenvolvimento.
 *
 * Reconexão:
 *   Reconecta automaticamente com backoff exponencial até BAILEYS_MAX_RECONNECT
 *   tentativas (padrão 5). Ao esgotar, marca a sessão como "failed".
 */

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  isJidBroadcast,
  jidNormalizedUser
} = require('@whiskeysockets/baileys');

const path = require('path');
const fs = require('fs');
const pino = require('pino');

const { sanitizeId, sessionKey, parseSessionKey, maxReconnectAttempts, resolveSessionsDir } = require('./util');
const db = require('./db');

// Diretório de sessões (resolvido uma única vez, com fallback para /tmp).
const SESSIONS_DIR = resolveSessionsDir();
const CLIENTS_DIR = path.join(SESSIONS_DIR, 'clients');

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function useDb() {
  return db.dbEnabled() && db.dbStatus().ready;
}

// Map: sessionKey → sessão
const sessions = new Map();
// Map: sessionKey → Set<fn(eventName, payload)>
const listeners = new Map();
// Registro em memória de funcionários (estação + agente), para exibição imediata
// mesmo antes de a sessão conectar ou após um reinício sem banco.
const stationMeta = new Map();
// Fallback em memória do histórico de mensagens (quando não há banco).
// Map: `${clientId}::${stationId}::${jid}` → [evento, ...] (mais recentes primeiro)
const memoryMessages = new Map();
const MEMORY_MESSAGES_PER_CHAT = 500;

function emit(key, eventName, payload) {
  const fns = listeners.get(key);
  if (fns) for (const fn of fns) fn(eventName, payload);
  const wildcardFns = listeners.get('*');
  if (wildcardFns) for (const fn of wildcardFns) fn(eventName, { ...payload, sessionKey: key });
}

function subscribe(clientId, stationId, fn) {
  const key = sessionKey(clientId, stationId);
  if (!listeners.has(key)) listeners.set(key, new Set());
  listeners.get(key).add(fn);
  return () => listeners.get(key)?.delete(fn);
}

function authDirFor(clientId, stationId) {
  return path.join(CLIENTS_DIR, clientId, stationId);
}

function sessionInfo(key) {
  const s = sessions.get(key);
  if (!s) return null;
  return {
    clientId: s.clientId,
    stationId: s.stationId,
    agent: s.agent,
    status: s.status,
    profile: s.profile || null,
    qrDataUrl: s.qrDataUrl || null,
    pairingCode: s.pairingCode || null,
    connectedAt: s.connectedAt || null,
    attempts: s.retryCount || 0
  };
}

function allSessions(clientId) {
  const infos = [];
  for (const [key, s] of sessions.entries()) {
    if (clientId && s.clientId !== clientId) continue;
    infos.push(sessionInfo(key));
  }
  return infos;
}

/** Registra/atualiza um funcionário (estação + agente) em memória. */
function rememberStation(clientId, stationId, agent) {
  if (!agent) return;
  stationMeta.set(sessionKey(clientId, stationId), { clientId, stationId, agent });
}

// ── histórico de mensagens (banco com fallback em memória) ───────────────────

function memorySaveMessage(event) {
  const key = `${event.clientId}::${event.stationId}::${event.remoteJid}`;
  const list = memoryMessages.get(key) || [];
  list.unshift(event);
  if (list.length > MEMORY_MESSAGES_PER_CHAT) list.length = MEMORY_MESSAGES_PER_CHAT;
  memoryMessages.set(key, list);
}

function memoryChats(clientId, stationId, limit) {
  const prefix = `${clientId}::${stationId}::`;
  const chats = [];
  for (const [key, list] of memoryMessages) {
    if (!key.startsWith(prefix) || !list.length) continue;
    const last = list[0];
    chats.push({
      jid: key.slice(prefix.length),
      lastMessage: last.text,
      lastDirection: last.direction,
      contactName: last.contactName || null,
      lastMessageAt: last.timestamp
    });
  }
  return chats
    .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0))
    .slice(0, limit);
}

/** Persiste uma mensagem: sempre em memória e, quando há banco, também nele. */
function persistMessage(event) {
  // Cópia enxuta (sem o objeto bruto do Baileys) para o histórico.
  const clean = {
    id: event.id,
    clientId: event.clientId,
    stationId: event.stationId,
    direction: event.direction,
    remoteJid: event.remoteJid,
    contact: event.contact,
    contactName: event.contactName || null,
    text: event.text,
    messageType: event.messageType,
    timestamp: event.timestamp
  };
  memorySaveMessage(clean);
  if (useDb()) {
    db.saveMessage({
      clientId: clean.clientId,
      stationId: clean.stationId,
      jid: clean.remoteJid,
      messageId: clean.id,
      direction: clean.direction,
      sender: clean.direction === 'inbound' ? clean.contact : null,
      contactName: clean.contactName,
      text: clean.text,
      messageType: clean.messageType,
      timestamp: clean.timestamp
    }).catch((err) => console.error('[sessions] falha ao salvar mensagem:', err.message));
  }
}

/** Conversas de uma estação (mais recentes primeiro). */
async function getChats(clientId, stationId, limit = 100) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  if (useDb()) {
    try {
      return await db.listChats(cid, sid, limit);
    } catch (err) {
      console.error('[sessions] listChats (banco):', err.message);
    }
  }
  return memoryChats(cid, sid, limit);
}

/** Histórico de mensagens de uma conversa (mais recentes primeiro). */
async function getMessages(clientId, stationId, jid, limit = 100) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  if (useDb()) {
    try {
      return await db.listMessages(cid, sid, jid, limit);
    } catch (err) {
      console.error('[sessions] listMessages (banco):', err.message);
    }
  }
  return (memoryMessages.get(`${cid}::${sid}::${jid}`) || []).slice(0, limit);
}

/** Lista funcionários/estações do cliente: ativos + registrados em memória/banco. */
async function listStations(clientId) {
  const cid = sanitizeId(clientId, 'clientId');
  const byId = new Map();

  for (const info of allSessions(cid)) byId.set(info.stationId, { ...info });

  for (const [key, meta] of stationMeta) {
    const parsed = parseSessionKey(key);
    if (parsed.clientId !== cid) continue;
    const existing = byId.get(parsed.stationId);
    if (!existing) {
      byId.set(parsed.stationId, { stationId: parsed.stationId, agent: meta.agent, status: 'disconnected' });
    } else if (!existing.agent) {
      existing.agent = meta.agent;
    }
  }

  if (useDb()) {
    try {
      for (const row of await db.listStations(cid)) {
        const existing = byId.get(row.stationId);
        if (!existing) byId.set(row.stationId, row);
        else if (!existing.agent) existing.agent = row.agent;
      }
    } catch (err) {
      console.error('[sessions] listStations (banco):', err.message);
    }
  }

  return Array.from(byId.values());
}

/**
 * Inicia ou restaura a sessão de um par (clientId, stationId).
 */
async function startSession(clientId, stationId, agent, options = {}) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const key = sessionKey(cid, sid);

  rememberStation(cid, sid, agent);

  const existing = sessions.get(key);
  if (existing && existing.status === 'connected') {
    // Já conectado — nada a fazer.
    return sessionInfo(key);
  }
  if (existing && existing.status === 'connecting' && !options.phoneNumber) {
    // Já está exibindo QR: reaproveita a sessão e reemite o QR/código para quem
    // acabou de abrir o painel (pode ter perdido o evento anterior).
    if (existing.qrDataUrl) emit(key, 'qr', { qrDataUrl: existing.qrDataUrl });
    if (existing.pairingCode) emit(key, 'pairing_code', { pairingCode: existing.pairingCode });
    return sessionInfo(key);
  }
  if (existing?.timer) clearTimeout(existing.timer);
  if (existing?.socket) {
    try { existing.socket.end(undefined); } catch (_) {}
  }
  const carriedAttempts = existing?.retryCount || 0;

  const authDir = authDirFor(cid, sid);
  ensureDir(authDir);

  let state; let saveCreds;
  if (useDb()) {
    ({ state, saveCreds } = await db.usePostgresAuthState(cid, sid));
  } else {
    ({ state, saveCreds } = await useMultiFileAuthState(authDir));
  }

  const { version } = await fetchLatestBaileysVersion();
  const logger = pino({ level: 'silent' });

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false,
    browser: ['Império Digital', 'Chrome', '124.0']
  });

  const session = {
    socket: sock,
    clientId: cid,
    stationId: sid,
    agent,
    status: 'connecting',
    profile: null,
    qrDataUrl: null,
    pairingCode: null,
    connectedAt: null,
    retryCount: carriedAttempts,
    timer: null
  };
  sessions.set(key, session);
  emit(key, 'status', { status: 'connecting', clientId: cid, stationId: sid });

  // --- Persistência das credenciais ---
  sock.ev.on('creds.update', async () => {
    try { await saveCreds(); } catch (err) {
      console.error(`[sessions] falha ao salvar credenciais (${key}):`, err.message);
    }
  });

  // --- Ciclo de conexão ---
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      const QRCode = require('qrcode');
      const dataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      session.qrDataUrl = dataUrl;
      session.pairingCode = null;
      emit(key, 'qr', { qrDataUrl: dataUrl });
    }

    if (connection === 'open') {
      session.status = 'connected';
      session.qrDataUrl = null;
      session.pairingCode = null;
      session.connectedAt = new Date().toISOString();
      session.retryCount = 0;

      try {
        const jid = jidNormalizedUser(sock.user.id);
        const profilePic = await sock.profilePictureUrl(jid, 'image').catch(() => null);
        session.profile = {
          jid,
          name: sock.user.name || agent,
          phone: jid.split('@')[0],
          picture: profilePic
        };
      } catch (_) {
        session.profile = {
          jid: sock.user?.id,
          name: sock.user?.name || agent,
          phone: sock.user?.id?.split(':')[0] || sock.user?.id?.split('@')[0],
          picture: null
        };
      }

      if (useDb()) {
        db.upsertMeta({
          clientId: cid, stationId: sid, agent, status: 'connected',
          phone: session.profile.phone, name: session.profile.name,
          picture: session.profile.picture, connectedAt: session.connectedAt
        }).catch((err) => console.error('[sessions] upsertMeta:', err.message));
      }

      emit(key, 'connected', {
        status: 'connected', profile: session.profile, connectedAt: session.connectedAt
      });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      session.qrDataUrl = null;
      session.pairingCode = null;

      if (loggedOut) {
        session.status = 'logged_out';
        emit(key, 'disconnected', { status: 'logged_out', reason: statusCode });
        try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (_) {}
        if (useDb()) db.deleteSession(cid, sid).catch(() => {});
        sessions.delete(key);
        return;
      }

      session.status = 'disconnected';
      emit(key, 'disconnected', { status: 'disconnected', reason: statusCode });
      scheduleReconnect(session, statusCode);
    }
  });

  // --- Código de pareamento ---
  // requestPairingCode envia um IQ pelo websocket, então é preciso aguardar a
  // conexão abrir. Um pequeno atraso evita o erro "Connection Closed" quando o
  // socket ainda está negotiationando.
  if (options.phoneNumber && !sock.authState.creds.registered) {
    const phone = String(options.phoneNumber).replace(/\D/g, '');
    setTimeout(() => {
      sock.requestPairingCode(phone).then((code) => {
        session.pairingCode = code;
        emit(key, 'pairing_code', { pairingCode: code });
      }).catch((err) => emit(key, 'error', { message: err.message }));
    }, 2500);
  }

  // --- Mensagens recebidas ---
  sock.ev.on('messages.upsert', ({ messages: msgs, type }) => {
    if (type !== 'notify') return;
    for (const msg of msgs) {
      if (!msg.message) continue;
      if (isJidBroadcast(msg.key.remoteJid)) continue;
      if (msg.key.fromMe) continue;

      const text =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        msg.message.videoMessage?.caption ||
        null;

      const event = {
        id: msg.key.id,
        clientId: cid,
        stationId: sid,
        agent,
        direction: 'inbound',
        remoteJid: msg.key.remoteJid,
        contact: msg.key.remoteJid.split('@')[0],
        contactName: msg.pushName || null,
        text,
        messageType: Object.keys(msg.message)[0],
        timestamp: msg.messageTimestamp
          ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
          : new Date().toISOString(),
        raw: msg
      };

      persistMessage(event);
      emit(key, 'message', event);
      emit(key, 'message:inbound', event);
    }
  });

  // --- Recibos de leitura / status ---
  sock.ev.on('messages.update', (updates) => {
    for (const upd of updates) emit(key, 'message:update', { clientId: cid, stationId: sid, ...upd });
  });

  return sessionInfo(key);
}

/**
 * Agenda reconexão automática com backoff exponencial, respeitando o limite
 * de tentativas definido em BAILEYS_MAX_RECONNECT.
 */
function scheduleReconnect(session, statusCode) {
  const key = sessionKey(session.clientId, session.stationId);
  const max = maxReconnectAttempts();

  if (session.retryCount >= max) {
    session.status = 'failed';
    console.warn(`[sessions] reconexão esgotada para ${key} (${session.retryCount}/${max}).`);
    emit(key, 'disconnected', { status: 'failed', reason: statusCode, attempts: session.retryCount });
    return;
  }

  session.retryCount += 1;
  const delay = Math.min(30000, 2000 * Math.pow(2, session.retryCount - 1));
  console.log(`[sessions] reconectando ${key} em ${delay}ms (tentativa ${session.retryCount}/${max}).`);
  session.timer = setTimeout(() => {
    if (sessions.has(key) && sessions.get(key).status === 'disconnected') {
      startSession(session.clientId, session.stationId, session.agent, {}).catch(() => {});
    }
  }, delay);
}

/** Encerra uma sessão (logout) e apaga credenciais persistidas. */
async function logoutSession(clientId, stationId) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const key = sessionKey(cid, sid);
  const s = sessions.get(key);
  if (!s) return false;

  if (s.timer) clearTimeout(s.timer);
  try {
    await s.socket.logout();
  } catch (_) {
    try { s.socket.end(undefined); } catch (_) {}
  }

  const authDir = authDirFor(cid, sid);
  try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (_) {}
  if (useDb()) { try { await db.deleteSession(cid, sid); } catch (_) {} }

  sessions.delete(key);
  emit(key, 'disconnected', { status: 'logged_out' });
  return true;
}

/** Envia uma mensagem de texto em nome de uma sessão. */
async function sendText(clientId, stationId, to, text) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const key = sessionKey(cid, sid);
  const s = sessions.get(key);
  if (!s || s.status !== 'connected') throw new Error('Estação não conectada.');
  const jid = to.includes('@') ? to : `${String(to).replace(/\D/g, '')}@s.whatsapp.net`;
  const sent = await s.socket.sendMessage(jid, { text });
  const event = {
    id: sent.key.id,
    clientId: cid,
    stationId: sid,
    agent: s.agent,
    direction: 'outbound',
    remoteJid: jid,
    contact: String(to).replace(/\D/g, ''),
    contactName: null,
    text,
    messageType: 'conversation',
    timestamp: new Date().toISOString()
  };
  persistMessage(event);
  emit(key, 'message', event);
  emit(key, 'message:outbound', event);
  return event;
}

/**
 * Persiste o nome do agente (metadado) para que a restauração automática
 * mantenha a associação correta mesmo sem a sessão em memória.
 */
async function saveSessionMeta(clientId, stationId, agent) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  rememberStation(cid, sid, agent);
  if (useDb()) {
    await db.upsertMeta({ clientId: cid, stationId: sid, agent });
    return;
  }
  const dir = authDirFor(cid, sid);
  ensureDir(dir);
  fs.writeFileSync(
    path.join(dir, '_meta.json'),
    JSON.stringify({ clientId: cid, stationId: sid, agent, createdAt: new Date().toISOString() })
  );
}

/**
 * Restaura todas as sessões persistidas ao iniciar o servidor.
 * Prioriza o banco de dados; recorre ao disco apenas em modo local.
 */
async function restoreAllSessions() {
  ensureDir(SESSIONS_DIR);

  if (useDb()) {
    let stored = [];
    try {
      stored = await db.listStoredSessions();
    } catch (err) {
      console.error('[sessions] falha ao listar sessões no banco:', err.message);
    }
    console.log(`[sessions] restaurando ${stored.length} sessão(ões) do banco…`);
    for (const item of stored) {
      try {
        await startSession(item.clientId, item.stationId, item.agent || item.stationId, {});
      } catch (err) {
        console.error(`[sessions] falha ao restaurar ${item.clientId}/${item.stationId}:`, err.message);
      }
    }
    return stored.length;
  }

  return restoreFromDisk();
}

/** Restauração em modo local (sem banco): varre clientes e o layout legado. */
function restoreFromDisk() {
  const found = [];

  // Layout multi-tenant: sessions/clients/<clientId>/<stationId>/creds.json
  try {
    const clients = fs.existsSync(CLIENTS_DIR)
      ? fs.readdirSync(CLIENTS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())
      : [];
    for (const c of clients) {
      const clientPath = path.join(CLIENTS_DIR, c.name);
      const stations = fs.readdirSync(clientPath, { withFileTypes: true }).filter((e) => e.isDirectory());
      for (const s of stations) found.push({ clientId: c.name, stationId: s.name });
    }
  } catch (_) {}

  // Layout legado: sessions/<stationId>/creds.json  (clientId = default)
  try {
    const entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const e of entries) {
      if (e.name === 'clients') continue;
      found.push({ clientId: 'default', stationId: e.name });
    }
  } catch (_) {}

  let restored = 0;
  for (const { clientId, stationId } of found) {
    let agent = stationId;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(authDirFor(clientId, stationId), '_meta.json'), 'utf8'));
      agent = meta.agent || stationId;
    } catch (_) {}
    const credsFile = path.join(authDirFor(clientId, stationId), 'creds.json');
    if (!fs.existsSync(credsFile)) continue;
    startSession(clientId, stationId, agent).catch(() => {});
    restored += 1;
  }
  return restored;
}

module.exports = {
  startSession,
  logoutSession,
  sendText,
  sessionInfo: (clientId, stationId) => sessionInfo(sessionKey(sanitizeId(clientId, 'clientId'), sanitizeId(stationId, 'stationId'))),
  allSessions,
  listStations,
  getChats,
  getMessages,
  subscribe,
  restoreAllSessions,
  saveSessionMeta,
  SESSIONS_DIR,
  _parseSessionKey: parseSessionKey
};
