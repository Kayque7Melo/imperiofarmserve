/**
 * SessionManager — gerencia sessões independentes do Baileys por funcionário.
 *
 * Cada sessão é identificada por um stationId (ex: "mesa-ana").
 * O estado de autenticação fica gravado em disco na pasta ./sessions/<stationId>/.
 * Eventos em tempo real são propagados via callbacks registrados externamente.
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

const SESSIONS_DIR = path.resolve(process.env.SESSIONS_DIR || path.join(__dirname, '..', 'sessions'));

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}
ensureDir(SESSIONS_DIR);

// Map: stationId → { socket, state, eventListeners: Set<fn>, status, profile, qrDataUrl, pairingCode }
const sessions = new Map();

// Map: stationId → Set<fn(eventName, payload)>
const listeners = new Map();

function emit(stationId, eventName, payload) {
  const fns = listeners.get(stationId);
  if (fns) for (const fn of fns) fn(eventName, payload);
  // Also emit to '*' wildcard listeners
  const wildcardFns = listeners.get('*');
  if (wildcardFns) for (const fn of wildcardFns) fn(eventName, { stationId, ...payload });
}

/**
 * Subscribe to events for a specific station (or '*' for all stations).
 * Returns an unsubscribe function.
 */
function subscribe(stationId, fn) {
  if (!listeners.has(stationId)) listeners.set(stationId, new Set());
  listeners.get(stationId).add(fn);
  return () => listeners.get(stationId)?.delete(fn);
}

/**
 * Returns current session info without the socket object.
 */
function sessionInfo(stationId) {
  const s = sessions.get(stationId);
  if (!s) return null;
  return {
    stationId,
    agent: s.agent,
    status: s.status,
    profile: s.profile || null,
    qrDataUrl: s.qrDataUrl || null,
    pairingCode: s.pairingCode || null,
    connectedAt: s.connectedAt || null
  };
}

function allSessions() {
  return Array.from(sessions.keys()).map(sessionInfo);
}

/**
 * Start or restore a WhatsApp session for a station.
 * @param {string} stationId  - unique key (e.g. "mesa-ana")
 * @param {string} agent      - human-readable employee name
 * @param {object} options    - { phoneNumber? } for pairing-code flow
 */
async function startSession(stationId, agent, options = {}) {
  // If already running and connected, do nothing
  const existing = sessions.get(stationId);
  if (existing && (existing.status === 'connected' || existing.status === 'connecting')) {
    return sessionInfo(stationId);
  }

  // Close previous socket if any
  if (existing?.socket) {
    try { existing.socket.end(undefined); } catch (_) {}
  }

  const authDir = path.join(SESSIONS_DIR, stationId);
  ensureDir(authDir);

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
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
    agent,
    status: 'connecting',
    profile: null,
    qrDataUrl: null,
    pairingCode: null,
    connectedAt: null
  };
  sessions.set(stationId, session);
  emit(stationId, 'status', { status: 'connecting' });

  // --- Credential persistence ---
  sock.ev.on('creds.update', saveCreds);

  // --- QR Code ---
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // Generate QR as data URL
      const QRCode = require('qrcode');
      const dataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      session.qrDataUrl = dataUrl;
      session.pairingCode = null;
      emit(stationId, 'qr', { qrDataUrl: dataUrl });
    }

    if (connection === 'open') {
      session.status = 'connected';
      session.qrDataUrl = null;
      session.pairingCode = null;
      session.connectedAt = new Date().toISOString();

      // Load profile info
      try {
        const jid = jidNormalizedUser(sock.user.id);
        const [result] = await sock.onWhatsApp(jid.replace('@s.whatsapp.net', ''));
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

      emit(stationId, 'connected', {
        status: 'connected',
        profile: session.profile,
        connectedAt: session.connectedAt
      });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      session.status = loggedOut ? 'logged_out' : 'disconnected';
      session.qrDataUrl = null;
      session.pairingCode = null;

      emit(stationId, 'disconnected', { status: session.status, reason: statusCode });

      if (loggedOut) {
        // Wipe auth files
        try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (_) {}
        sessions.delete(stationId);
      } else if (statusCode !== DisconnectReason.connectionClosed) {
        // Auto-reconnect after 3 seconds (unless cleanly closed)
        setTimeout(() => {
          if (sessions.has(stationId) && sessions.get(stationId).status === 'disconnected') {
            startSession(stationId, agent, {}).catch(() => {});
          }
        }, 3000);
      }
    }
  });

  // --- Pairing code request ---
  if (options.phoneNumber && !sock.authState.creds.registered) {
    // Strip non-digits
    const phone = String(options.phoneNumber).replace(/\D/g, '');
    try {
      const code = await sock.requestPairingCode(phone);
      session.pairingCode = code;
      emit(stationId, 'pairing_code', { pairingCode: code });
    } catch (err) {
      emit(stationId, 'error', { message: err.message });
    }
  }

  // --- Inbound messages ---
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
        stationId,
        agent,
        direction: 'inbound',
        remoteJid: msg.key.remoteJid,
        contact: msg.key.remoteJid.split('@')[0],
        text,
        messageType: Object.keys(msg.message)[0],
        timestamp: msg.messageTimestamp
          ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
          : new Date().toISOString(),
        raw: msg
      };

      emit(stationId, 'message', event);
      emit(stationId, 'message:inbound', event);
    }
  });

  // --- Read receipts & status updates ---
  sock.ev.on('messages.update', (updates) => {
    for (const upd of updates) {
      emit(stationId, 'message:update', { stationId, ...upd });
    }
  });

  return sessionInfo(stationId);
}

/**
 * Disconnect a station cleanly (logout).
 */
async function logoutSession(stationId) {
  const s = sessions.get(stationId);
  if (!s) return false;
  try {
    await s.socket.logout();
  } catch (_) {
    s.socket.end(undefined);
  }
  const authDir = path.join(SESSIONS_DIR, stationId);
  try { fs.rmSync(authDir, { recursive: true, force: true }); } catch (_) {}
  sessions.delete(stationId);
  emit(stationId, 'disconnected', { status: 'logged_out' });
  return true;
}

/**
 * Send a text message on behalf of a station.
 */
async function sendText(stationId, to, text) {
  const s = sessions.get(stationId);
  if (!s || s.status !== 'connected') throw new Error('Estação não conectada.');
  const jid = to.includes('@') ? to : `${to.replace(/\D/g, '')}@s.whatsapp.net`;
  const sent = await s.socket.sendMessage(jid, { text });
  const event = {
    id: sent.key.id,
    stationId,
    agent: s.agent,
    direction: 'outbound',
    remoteJid: jid,
    contact: to.replace(/\D/g, ''),
    text,
    timestamp: new Date().toISOString()
  };
  emit(stationId, 'message', event);
  emit(stationId, 'message:outbound', event);
  return event;
}

/**
 * Restore all persisted sessions on server startup.
 */
async function restoreAllSessions() {
  ensureDir(SESSIONS_DIR);
  let entries;
  try { entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }); } catch (_) { return; }
  const dirs = entries.filter(e => e.isDirectory()).map(e => e.name);
  // Try to read a metadata file (agent name) alongside the creds
  for (const stationId of dirs) {
    const metaFile = path.join(SESSIONS_DIR, stationId, '_meta.json');
    let agent = stationId;
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      agent = meta.agent || stationId;
    } catch (_) {}
    const credsFile = path.join(SESSIONS_DIR, stationId, 'creds.json');
    if (fs.existsSync(credsFile)) {
      startSession(stationId, agent).catch(() => {});
    }
  }
}

/**
 * Persist agent metadata alongside Baileys auth state.
 */
function saveSessionMeta(stationId, agent) {
  ensureDir(path.join(SESSIONS_DIR, stationId));
  const metaFile = path.join(SESSIONS_DIR, stationId, '_meta.json');
  fs.writeFileSync(metaFile, JSON.stringify({ stationId, agent, createdAt: new Date().toISOString() }));
}

module.exports = {
  startSession,
  logoutSession,
  sendText,
  sessionInfo,
  allSessions,
  subscribe,
  restoreAllSessions,
  saveSessionMeta
};
