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
const MEMORY_MESSAGES_PER_CHAT = 5000;
const messageSeen = new Set();
const messagePending = new Set();
const MESSAGE_SEEN_LIMIT = 100000;

// Cache de foto de perfil por contato (evita consultar o WhatsApp repetidamente).
// Map: `${clientId}::${stationId}::${jid}` → { picture, at }
const profileCache = new Map();
const PROFILE_TTL_MS = 60 * 60 * 1000;
const PROFILE_MISS_TTL_MS = 15 * 1000;
const contactDirectory = new Map();
const chatDirectory = new Map();
const lidToPhone = new Map();
const phoneToLid = new Map();

function contactKey(clientId, stationId, jid) {
  return `${clientId}::${stationId}::${jid}`;
}

function rememberChats(clientId, stationId, chats = []) {
  for (const chat of chats) {
    if (!chat?.id) continue;
    const originalJid = jidNormalizedUser(chat.id);
    // Baileys 6 retains pnJid/lidJid on history conversations, not on every message key.
    rememberLidPair(clientId, stationId, chat.lidJid || (originalJid.endsWith('@lid') ? originalJid : ''), chat.pnJid || (phoneJid(originalJid) ? originalJid : ''));
    const jid = lidToPhone.get(contactKey(clientId, stationId, originalJid)) || originalJid;
    const key = contactKey(clientId, stationId, jid);
    const previous = chatDirectory.get(key) || { jid };
    const isGroup = jid.endsWith('@g.us');
    const muteRaw = chat.muteEndTime?.toNumber?.() ?? chat.muteEndTime;
    chatDirectory.set(key, {
      ...previous,
      jid,
      name: isGroup
        ? (chat.subject || chat.name || previous.name || null)
        : (cleanContactName(chat.name || chat.pushName, phoneJid(jid)) || previous.name || null),
      isGroup,
      archived: chat.archived == null ? previous.archived : Boolean(chat.archived),
      unreadCount: Number.isFinite(Number(chat.unreadCount)) ? Number(chat.unreadCount) : (previous.unreadCount || 0),
      muteEndTime: chat.muteEndTime == null ? (previous.muteEndTime || null) : (Number.isFinite(Number(muteRaw)) ? Number(muteRaw) : null),
      participants: Array.isArray(chat.participants) ? chat.participants.length : (previous.participants || 0),
      lastMessageAt: chat.conversationTimestamp
        ? new Date(Number(chat.conversationTimestamp) * 1000).toISOString()
        : (previous.lastMessageAt || null)
    });
  }
}

function publicChat(clientId, stationId, jid, values = {}) {
  jid = lidToPhone.get(contactKey(clientId, stationId, jid)) || jid;
  const directory = chatDirectory.get(contactKey(clientId, stationId, jid)) || {};
  const contact = contactDirectory.get(contactKey(clientId, stationId, jid)) || {};
  const isGroup = jid.endsWith('@g.us') || Boolean(directory.isGroup);
  return {
    ...values,
    jid,
    contactName: isGroup ? (directory.name || values.groupName || null) : (values.contactName || directory.name || contact.name || null),
    number: isGroup ? null : (values.number || phoneJid(lidToPhone.get(contactKey(clientId, stationId, jid)) || jid) || null),
    picture: values.picture || contact.picture || null,
    isGroup,
    archived: values.archived == null ? Boolean(directory.archived) : Boolean(values.archived),
    unreadCount: values.unreadCount == null ? (directory.unreadCount || 0) : Number(values.unreadCount),
    muteEndTime: values.muteEndTime == null ? (directory.muteEndTime || null) : values.muteEndTime,
    participants: directory.participants || 0
  };
}

function phoneJid(jid) {
  if (!jid) return '';
  const [user, server] = String(jid).split('@');
  if (!['s.whatsapp.net', 'c.us'].includes(server)) return '';
  return (user || '').split(':')[0].replace(/\D/g, '');
}

function phoneNumberValue(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes('@')) return phoneJid(raw);
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : '';
}

function normalizePhoneJid(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes('@')) {
    const jid = jidNormalizedUser(raw);
    return phoneJid(jid) ? jid : '';
  }
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? `${digits}@s.whatsapp.net` : '';
}

function cleanContactName(value, number = '') {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  if (!name || /^[-–—.]$/.test(name) || /^(contato sem nome|unknown|undefined|null)$/i.test(name)) return null;
  const digits = name.replace(/\D/g, '');
  if (digits && (digits === String(number || '').replace(/\D/g, '') || (!/\s/.test(name) && digits.length >= 8 && digits.length <= 15))) return null;
  return name;
}

function rememberLidPair(clientId, stationId, lid, jid) {
  if (!lid || !jid) return;
  const lidValue = String(lid).trim();
  const phoneValue = String(jid).trim();
  const lidJid = lidValue.includes('@') ? jidNormalizedUser(lidValue) : `${lidValue.replace(/\D/g, '')}@lid`;
  const phone = normalizePhoneJid(phoneValue);
  if (lidJid.endsWith('@lid') && phoneJid(phone).length >= 8) {
    const key = contactKey(clientId, stationId, lidJid);
    const previous = lidToPhone.get(key);
    if (previous && previous !== phone) phoneToLid.delete(contactKey(clientId, stationId, previous));
    lidToPhone.set(key, phone);
    phoneToLid.set(contactKey(clientId, stationId, phone), lidJid);
    profileCache.delete(contactKey(clientId, stationId, lidJid));
    if (previous !== phone) migrateLidConversation(clientId, stationId, lidJid, phone);
  }
}

function migrateLidConversation(clientId, stationId, lidJid, phoneJidValue) {
  const fromKey = `${clientId}::${stationId}::${lidJid}`;
  const toKey = `${clientId}::${stationId}::${phoneJidValue}`;
  const oldMessages = memoryMessages.get(fromKey);
  if (oldMessages?.length) {
    const merged = new Map((memoryMessages.get(toKey) || []).map((message) => [message.id, message]));
    for (const message of oldMessages) merged.set(message.id, { ...message, remoteJid: phoneJidValue });
    memoryMessages.set(toKey, Array.from(merged.values()).sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0)).slice(0, MEMORY_MESSAGES_PER_CHAT));
    memoryMessages.delete(fromKey);
  }
  const oldChat = chatDirectory.get(fromKey);
  if (oldChat) {
    const current = chatDirectory.get(toKey) || {};
    chatDirectory.set(toKey, { ...oldChat, ...current, jid: phoneJidValue, name: current.name || oldChat.name });
    chatDirectory.delete(fromKey);
  }
  if (useDb()) {
    db.reassignMessagesJid(clientId, stationId, lidJid, phoneJidValue)
      .catch((err) => console.error('[sessions] falha ao consolidar conversa LID:', err.message));
  }
}

function rememberLidMappings(clientId, stationId, mappings = []) {
  for (const mapping of mappings) {
    if (!mapping) continue;
    rememberLidPair(clientId, stationId, mapping.lid, mapping.pn || mapping.phoneNumber || mapping.phone);
  }
}

function rememberContacts(clientId, stationId, contacts = []) {
  for (const contact of contacts) {
    if (!contact?.id) continue;
    const jid = jidNormalizedUser(contact.id);
    const picture = typeof contact.imgUrl === 'string' && /^https?:\/\//i.test(contact.imgUrl)
      ? contact.imgUrl
      : null;
    const pictureChanged = contact.imgUrl === 'changed' || contact.imgUrl === 'removed' || contact.imgUrl === null;
    const name = cleanContactName(contact.name || contact.notify || contact.verifiedName, phoneJid(jid));
    const saved = contactDirectory.get(contactKey(clientId, stationId, jid)) || {};
    const record = { ...saved, jid, name: name || saved.name || null, picture: picture || (pictureChanged ? null : saved.picture || null) };
    contactDirectory.set(contactKey(clientId, stationId, jid), record);

    const phone = phoneJid(jid)
      ? jid
      : (contact.phoneNumber || contact.pnJid || lidToPhone.get(contactKey(clientId, stationId, jid)) || '');
    const lid = contact.lid || contact.lidJid || (jid.endsWith('@lid') ? jid : phoneToLid.get(contactKey(clientId, stationId, jid)) || '');
    if (lid && phone) rememberLidPair(clientId, stationId, lid, phone);
    const mappedPhone = phone;
    if (jid.endsWith('@lid') && mappedPhone) rememberLidPair(clientId, stationId, jid, mappedPhone);

    const lidJid = String(lid || '').includes('@') ? jidNormalizedUser(lid) : lid ? `${String(lid).replace(/\D/g, '')}@lid` : '';
    const phoneValue = mappedPhone && (String(mappedPhone).includes('@') ? jidNormalizedUser(mappedPhone) : `${String(mappedPhone).replace(/\D/g, '')}@s.whatsapp.net`);
    if (lidJid && lidJid.endsWith('@lid')) {
      contactDirectory.set(contactKey(clientId, stationId, lidJid), { ...record, jid: lidJid });
    }
    if (phoneValue && phoneJid(phoneValue)) {
      contactDirectory.set(contactKey(clientId, stationId, phoneValue), { ...record, jid: phoneValue });
    }
    profileCache.delete(contactKey(clientId, stationId, jid));
    if (lidJid) profileCache.delete(contactKey(clientId, stationId, lidJid));
    if (phoneValue && phoneJid(phoneValue)) profileCache.delete(contactKey(clientId, stationId, phoneValue));
  }
}

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 6; i += 1) {
    const next = current?.ephemeralMessage?.message
      || current?.viewOnceMessage?.message
      || current?.viewOnceMessageV2?.message
      || current?.viewOnceMessageV2Extension?.message
      || current?.documentWithCaptionMessage?.message
      || current?.editedMessage?.message
      || current?.deviceSentMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}

/**
 * Extrai um texto legível de qualquer mensagem, cobrindo mídia. Assim o chat no
 * painel mostra algo coerente para imagem, áudio, vídeo, documento etc.
 */
function extractText(message) {
  message = unwrapMessage(message);
  if (!message) return null;
  if (message.reactionMessage) return `[Reação] ${message.reactionMessage.text || ''}`.trim();
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  const caption = message.imageMessage?.caption || message.videoMessage?.caption;
  if (caption) return caption;
  if (message.imageMessage) return '[Imagem]';
  if (message.videoMessage) return '[Vídeo]';
  if (message.audioMessage) return message.audioMessage.ptt ? '[Mensagem de voz]' : '[Áudio]';
  if (message.stickerMessage) return '[Figurinha]';
  if (message.documentMessage) {
    return message.documentMessage.fileName ? `[Documento] ${message.documentMessage.fileName}` : '[Documento]';
  }
  if (message.locationMessage) return '[Localização]';
  if (message.contactMessage) return '[Contato]';
  if (message.buttonsResponseMessage) return message.buttonsResponseMessage.selectedDisplayText || '[Resposta]';
  if (message.listResponseMessage) return message.listResponseMessage.title || '[Resposta de lista]';
  if (message.interactiveResponseMessage) return '[Resposta interativa]';
  if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3) return '[Enquete]';
  if (message.pollUpdateMessage) return '[Voto em enquete]';
  if (message.callLogMesssage || message.callLogMessage) return '[Ligação]';
  if (message.protocolMessage || message.senderKeyDistributionMessage) return null;
  return null;
}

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
    lastError: s.lastError || null,
    connectedAt: s.connectedAt || null,
    historySync: s.historySync || null,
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
  if (list.some((item) => item.id === event.id)) return;
  const index = list.findIndex((other) => other.timestamp < event.timestamp || (other.timestamp === event.timestamp && other.id < event.id));
  list.splice(index < 0 ? list.length : index, 0, event);
  if (list.length > MEMORY_MESSAGES_PER_CHAT) list.length = MEMORY_MESSAGES_PER_CHAT;
  memoryMessages.set(key, list);
}

function memoryChats(clientId, stationId, limit) {
  const prefix = `${clientId}::${stationId}::`;
  const chats = [];
  for (const [key, list] of memoryMessages) {
    if (!key.startsWith(prefix) || !list.length) continue;
    const last = list[0];
    // Nome: usa o pushName mais recente disponível na conversa.
    let name = null;
    for (const m of list) { if (m.contactName) { name = m.contactName; break; } }
    chats.push({
      jid: key.slice(prefix.length),
      lastMessage: last.text,
      lastMessageId: last.id,
      lastDirection: last.direction,
      contactName: name,
      lastMessageAt: last.timestamp
    });
  }
  return chats
    .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0))
    .slice(0, limit);
}

/** Persiste primeiro e só então libera mensagens para o desktop sincronizar. */
async function persistMessages(events) {
  const fresh = [];
  for (const event of events) {
    if (!event?.id || !event.remoteJid) continue;
    const dedupeKey = `${event.clientId}::${event.stationId}::${event.id}`;
    if (messageSeen.has(dedupeKey) || messagePending.has(dedupeKey)) continue;
    messagePending.add(dedupeKey);
    fresh.push({
      dedupeKey,
      id: event.id,
      clientId: event.clientId,
      stationId: event.stationId,
      direction: event.direction,
      remoteJid: event.remoteJid,
      contact: event.contact || null,
      contactName: event.contactName || null,
      text: event.text || '',
      messageType: event.messageType || 'conversation',
      key: event.key || null,
      messageTimestamp: event.messageTimestamp ?? null,
      isGroup: Boolean(event.isGroup),
      timestamp: event.timestamp || new Date().toISOString()
    });
  }
  if (!fresh.length) return [];

  let insertedIds = null;
  let databaseFailed = false;
  if (useDb()) {
    const rows = fresh.map((msg) => ({
        clientId: msg.clientId,
        stationId: msg.stationId,
        jid: msg.remoteJid,
        messageId: msg.id,
        direction: msg.direction,
        sender: msg.direction === 'inbound' ? msg.contact : null,
        contactName: msg.contactName,
        text: msg.text,
        messageType: msg.messageType,
        key: msg.key,
        messageTimestamp: msg.messageTimestamp,
        timestamp: msg.timestamp
    }));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        insertedIds = new Set(await db.saveMessages(rows));
        break;
      } catch (err) {
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
        else {
          databaseFailed = true;
          console.error('[sessions] mensagens mantidas em memória após falha de gravação:', err.code || err.name);
        }
      }
    }
  }

  const accepted = insertedIds
    ? fresh.filter((msg) => insertedIds.has(msg.id))
    : fresh;
  for (const msg of fresh) {
    messagePending.delete(msg.dedupeKey);
    if (!databaseFailed) messageSeen.add(msg.dedupeKey);
    delete msg.dedupeKey;
    if (messageSeen.size > MESSAGE_SEEN_LIMIT) messageSeen.delete(messageSeen.values().next().value);
  }
  for (const msg of accepted) memorySaveMessage(msg);
  return accepted;
}

async function persistMessage(event) {
  return (await persistMessages([event])).length > 0;
}

function messageFromBaileys(msg, clientId, stationId, agent) {
  const key = msg?.key || {};
  const jid = key.remoteJid;
  if (!msg?.key?.id || !jid || !msg.message || isJidBroadcast(jid)) return null;
  const alternateRemote = key.remoteJidAlt || (!key.fromMe ? key.senderPn : null);
  if (String(jid).endsWith('@lid') && alternateRemote) rememberLidPair(clientId, stationId, jid, alternateRemote);
  const participant = key.participant || '';
  const alternateParticipant = key.participantAlt || key.participantPn || '';
  if (!key.fromMe && participant.endsWith('@lid') && alternateParticipant) rememberLidPair(clientId, stationId, participant, alternateParticipant);
  const text = extractText(msg.message);
  if (text === null) return null;
  const senderJid = participant || jid;
  const senderPhone = phoneJid(normalizePhoneJid((key.fromMe ? alternateRemote : alternateParticipant || key.senderPn || alternateRemote) || senderJid))
    || phoneJid(lidToPhone.get(contactKey(clientId, stationId, senderJid)) || '');
  const contact = senderPhone || phoneJid(lidToPhone.get(contactKey(clientId, stationId, jid)) || '') || phoneJid(senderJid) || null;
  const mappedJid = lidToPhone.get(contactKey(clientId, stationId, jid)) || normalizePhoneJid(alternateRemote) || jid;
  const remoteJid = jid.endsWith('@g.us') ? jidNormalizedUser(jid) : jidNormalizedUser(mappedJid);
  const directory = contactDirectory.get(contactKey(clientId, stationId, jid))
    || contactDirectory.get(contactKey(clientId, stationId, mappedJid))
    || contactDirectory.get(contactKey(clientId, stationId, remoteJid));
  const timestamp = msg.messageTimestamp
    ? new Date(Number(msg.messageTimestamp) * 1000).toISOString()
    : new Date().toISOString();
  return {
    id: msg.key.id,
    clientId,
    stationId,
    agent,
    direction: key.fromMe ? 'outbound' : 'inbound',
    remoteJid,
    key: {
      remoteJid: jid,
      id: key.id,
      fromMe: Boolean(key.fromMe),
      ...(participant ? { participant } : {})
    },
    messageTimestamp: msg.messageTimestamp?.toNumber?.() ?? msg.messageTimestamp ?? null,
    isGroup: jid.endsWith('@g.us'),
    contact,
    contactName: jid.endsWith('@g.us')
      ? (chatDirectory.get(contactKey(clientId, stationId, jid))?.name || null)
      : (cleanContactName(directory?.name, contact) || (!key.fromMe && cleanContactName(msg.pushName, contact)) || null),
    text,
    messageType: Object.keys(unwrapMessage(msg.message) || {})[0] || 'conversation',
    timestamp
  };
}

/** Conversas de uma estação (mais recentes primeiro). */
async function getChats(clientId, stationId, limit = 100) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  if (useDb()) {
    try {
      const stored = await db.listChats(cid, sid, limit);
      const merged = new Map(stored.map((chat) => [chat.jid, chat]));
      for (const chat of memoryChats(cid, sid, limit)) {
        const current = merged.get(chat.jid);
        if (!current || new Date(chat.lastMessageAt || 0) > new Date(current.lastMessageAt || 0)) {
          merged.set(chat.jid, { ...current, ...chat, contactName: chat.contactName || current?.contactName });
        } else if (!current.contactName && chat.contactName) {
          merged.set(chat.jid, { ...current, contactName: chat.contactName });
        }
      }
      for (const [key, meta] of chatDirectory) {
        if (!key.startsWith(`${cid}::${sid}::`)) continue;
        const current = merged.get(meta.jid) || { jid: meta.jid };
        merged.set(meta.jid, publicChat(cid, sid, meta.jid, current));
      }
      return Array.from(merged.values()).map((chat) => publicChat(cid, sid, chat.jid, chat))
        .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0))
        .slice(0, limit);
    } catch (err) {
      console.error('[sessions] listChats (banco):', err.message);
    }
  }
  const merged = new Map(memoryChats(cid, sid, limit).map((chat) => [chat.jid, chat]));
  for (const [key, meta] of chatDirectory) {
    if (key.startsWith(`${cid}::${sid}::`)) merged.set(meta.jid, publicChat(cid, sid, meta.jid, merged.get(meta.jid) || {}));
  }
  return Array.from(merged.values()).map((chat) => publicChat(cid, sid, chat.jid, chat))
    .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0))
    .slice(0, limit);
}

/** Contatos sincronizados pela sessão, incluindo JIDs sem nome salvo. */
function getContacts(clientId, stationId, limit = 2000) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const prefix = `${cid}::${sid}::`;
  const byIdentity = new Map();
  for (const [key, contact] of contactDirectory) {
    if (!key.startsWith(prefix)) continue;
    const jid = contact.jid || key.slice(prefix.length);
    const server = jid.split('@')[1] || '';
    if (['broadcast', 'newsletter', 'status'].includes(server)) continue;
    const mapped = lidToPhone.get(contactKey(cid, sid, jid)) || jid;
    const number = phoneJid(mapped) || phoneNumberValue(contact.phoneNumber) || null;
    const identity = number || jid;
    const previous = byIdentity.get(identity) || {};
    const canonicalJid = number ? `${number}@s.whatsapp.net` : jid;
    byIdentity.set(identity, {
      jid: canonicalJid,
      name: contact.name || previous.name || null,
      number: number || previous.number || null,
      picture: contact.picture || previous.picture || null,
      isContact: true
    });
  }
  return Array.from(byIdentity.values()).slice(0, Math.max(1, Math.min(5000, Number(limit) || 2000)));
}

/** Histórico de mensagens de uma conversa (mais recentes primeiro). */
async function getMessages(clientId, stationId, jid, limit = 100, before = null, beforeId = null) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  jid = lidToPhone.get(contactKey(cid, sid, jidNormalizedUser(jid))) || jidNormalizedUser(jid);
  if (useDb()) {
    try {
      const stored = await db.listMessages(cid, sid, jid, limit, before, beforeId);
      const cursorTime = before ? new Date(before).getTime() : null;
      const memory = (memoryMessages.get(`${cid}::${sid}::${jid}`) || []).filter((message) => {
        if (!before) return true;
        const timestamp = new Date(message.timestamp).getTime();
        return timestamp < cursorTime
          || (timestamp === cursorTime && message.id < String(beforeId || ''));
      });
      const merged = new Map(stored.map((message) => [message.id, message]));
      for (const message of memory) {
        if (!merged.has(message.id)) merged.set(message.id, message);
      }
      return Array.from(merged.values())
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp) || b.id.localeCompare(a.id))
        .slice(0, limit);
    } catch (err) {
      console.error('[sessions] listMessages (banco):', err.message);
    }
  }
  return (memoryMessages.get(`${cid}::${sid}::${jid}`) || [])
    .filter((message) => !before
      || new Date(message.timestamp) < new Date(before)
      || (new Date(message.timestamp).getTime() === new Date(before).getTime()
        && message.id < String(beforeId || '')))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp) || b.id.localeCompare(a.id))
    .slice(0, limit);
}

async function requestOlderHistory(clientId, stationId, jid, oldest = {}) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const key = sessionKey(cid, sid);
  const session = sessions.get(key);
  const messageKey = oldest.key;
  const normalizedJid = jidNormalizedUser(jid);
  if (!session || session.status !== 'connected') throw new Error('Estação não conectada.');
  const keyJid = jidNormalizedUser(messageKey?.remoteJid || '');
  const canonical = (id) => lidToPhone.get(contactKey(cid, sid, id)) || id;
  if (!messageKey?.id || !keyJid || canonical(keyJid) !== canonical(normalizedJid)) {
    throw new Error('A mensagem mais antiga não tem uma chave válida para pedir o histórico.');
  }
  const timestamp = Number(oldest.messageTimestamp);
  if (!Number.isFinite(timestamp)) throw new Error('Não foi possível identificar a data da mensagem mais antiga.');
  const safeKey = {
    remoteJid: messageKey.remoteJid,
    id: String(messageKey.id),
    fromMe: Boolean(messageKey.fromMe),
    ...(messageKey.participant ? { participant: messageKey.participant } : {})
  };
  const requestId = await session.socket.fetchMessageHistory(Math.max(1, Math.min(50, Number(oldest.count) || 50)), safeKey, timestamp);
  return { ok: true, requestId };
}

async function modifyChat(clientId, stationId, jid, action, value) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const session = sessions.get(sessionKey(cid, sid));
  const normalizedJid = jidNormalizedUser(jid);
  if (!session || session.status !== 'connected') throw new Error('Estação não conectada.');
  if (!normalizedJid || !['@g.us', '@s.whatsapp.net', '@lid'].some((suffix) => normalizedJid.endsWith(suffix))) {
    throw new Error('Conversa inválida.');
  }

  const latest = (await getMessages(cid, sid, normalizedJid, 1))[0];
  const lastMessages = latest?.key
    ? [{ key: latest.key, messageTimestamp: latest.messageTimestamp ?? Number(new Date(latest.timestamp).getTime()) }]
    : [];
  if (['archive', 'unarchive', 'unread', 'read'].includes(action) && !lastMessages.length) {
    throw new Error('A sincronização ainda não trouxe a chave da mensagem mais recente desta conversa.');
  }

  const stateKey = contactKey(cid, sid, normalizedJid);
  const previous = chatDirectory.get(stateKey) || { jid: normalizedJid, isGroup: normalizedJid.endsWith('@g.us') };
  if (action === 'archive' || action === 'unarchive') {
    await session.socket.chatModify({ archive: action === 'archive', lastMessages }, normalizedJid);
    previous.archived = action === 'archive';
  } else if (action === 'mute') {
    const duration = Number(value);
    if (![8 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000].includes(duration)) throw new Error('Duração de silêncio inválida.');
    await session.socket.chatModify({ mute: duration }, normalizedJid);
    previous.muteEndTime = Date.now() + duration;
  } else if (action === 'unmute') {
    await session.socket.chatModify({ mute: null }, normalizedJid);
    previous.muteEndTime = null;
  } else if (action === 'unread') {
    await session.socket.chatModify({ markRead: false, lastMessages }, normalizedJid);
    previous.unreadCount = Math.max(1, previous.unreadCount || 0);
  } else if (action === 'read') {
    await session.socket.readMessages([lastMessages[0].key]);
    previous.unreadCount = 0;
  } else {
    throw new Error('Ação de conversa inválida.');
  }
  chatDirectory.set(stateKey, previous);
  const chat = publicChat(cid, sid, normalizedJid, previous);
  emit(sessionKey(cid, sid), 'chat_state', { chats: [chat] });
  return { ok: true, chat };
}

/**
 * Perfil do contato para exibição no chat: número, nome e foto.
 * A foto vem do WhatsApp (com cache de 1h); o nome vem do último pushName
 * conhecido (memória ou banco).
 */
async function getProfile(clientId, stationId, jid, { force = false } = {}) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const key = sessionKey(cid, sid);
  let mappedJid = lidToPhone.get(contactKey(cid, sid, jid)) || jid;
  const s = sessions.get(key);
  if (jid.endsWith('@g.us')) {
    const directoryKey = contactKey(cid, sid, jid);
    let group = chatDirectory.get(directoryKey) || { jid, isGroup: true };
    let picture = force ? null : (profileCache.get(`${key}::${jid}`)?.picture || null);
    if (s?.status === 'connected') {
      try {
        const metadata = await s.socket.groupMetadata(jid);
        group = { ...group, name: metadata.subject || group.name, participants: metadata.participants?.length || group.participants || 0 };
        chatDirectory.set(directoryKey, group);
      } catch (_) {}
      try { picture = await s.socket.profilePictureUrl(jid, 'image') || picture; } catch (_) {}
    }
    profileCache.set(`${key}::${jid}`, { picture, at: Date.now() });
    return { jid, number: null, name: group.name || null, picture, isGroup: true, participants: group.participants || 0 };
  }
  if (mappedJid === jid && jid.endsWith('@lid')) {
    try {
      const pn = await s?.socket?.signalRepository?.lidMapping?.getPNForLID?.(jid);
      const normalizedPn = normalizePhoneJid(pn);
      if (normalizedPn) {
        mappedJid = normalizedPn;
        rememberLidPair(cid, sid, jid, mappedJid);
      }
    } catch (_) {}
  }
  const directContact = contactDirectory.get(contactKey(cid, sid, jid)) || {};
  const phoneContact = contactDirectory.get(contactKey(cid, sid, mappedJid)) || {};
  const storedContact = {
    ...directContact,
    ...phoneContact,
    name: phoneContact.name || directContact.name || null,
    picture: phoneContact.picture || directContact.picture || null
  };
  const number = phoneJid(mappedJid);

  let name = storedContact?.name || null;
  for (const m of memoryMessages.get(`${cid}::${sid}::${jid}`) || []) {
    if (!name && m.contactName) { name = m.contactName; break; }
  }
  if (!name && useDb()) {
    try {
      for (const r of await db.listMessages(cid, sid, jid, 30)) {
        if (r.contactName) { name = r.contactName; break; }
      }
    } catch (_) {}
  }

  const cacheKey = `${key}::${jid}`;
  const cached = force ? null : profileCache.get(cacheKey);
  let picture;
  const cacheTtl = cached?.picture ? PROFILE_TTL_MS : PROFILE_MISS_TTL_MS;
  if (cached && Date.now() - cached.at < cacheTtl) {
    picture = cached.picture;
  } else {
    picture = force ? null : (storedContact?.picture || null);
    if (!picture && s && s.status === 'connected') {
      const candidates = Array.from(new Set([mappedJid, jid].filter(Boolean)));
      for (const candidate of candidates) {
        try {
          picture = await s.socket.profilePictureUrl(candidate, 'image');
          if (picture) break;
        } catch (_) {}
      }
    }
    profileCache.set(cacheKey, { picture, at: Date.now() });
  }

  return { jid, number, name: cleanContactName(name, number), picture, isGroup: false };
}

/**
 * Remove do servidor (memória + banco online) as mensagens já salvas no banco
 * local do desktop, liberando espaço. Aceita { ids }, { jid } ou { all }.
 */
async function purgeMessages(clientId, stationId, opts = {}) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  let removed = 0;

  if (opts.all) {
    const prefix = `${cid}::${sid}::`;
    for (const key of Array.from(memoryMessages.keys())) {
      if (key.startsWith(prefix)) {
        removed += (memoryMessages.get(key) || []).length;
        memoryMessages.delete(key);
      }
    }
  } else if (opts.jid) {
    const key = `${cid}::${sid}::${opts.jid}`;
    removed += (memoryMessages.get(key) || []).length;
    memoryMessages.delete(key);
  } else if (Array.isArray(opts.ids) && opts.ids.length) {
    const set = new Set(opts.ids);
    const prefix = `${cid}::${sid}::`;
    for (const [key, list] of memoryMessages) {
      if (!key.startsWith(prefix)) continue;
      memoryMessages.set(key, list.filter((m) => {
        if (set.has(m.id)) { removed += 1; return false; }
        return true;
      }));
    }
  }

  if (useDb()) {
    try { removed += await db.deleteMessages(cid, sid, opts); }
    catch (err) { console.error('[sessions] purge (banco):', err.message); }
  }
  return removed;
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
  // A reconexão automática mantém o backoff; uma ação manual deve iniciar do zero.
  const carriedAttempts = options.reconnect ? (existing?.retryCount || 0) : 0;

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
    browser: ['Império Digital', 'Chrome', '124.0'],
    syncFullHistory: true,
    emitOwnEvents: true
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
    lastError: null,
    connectedAt: null,
    historySync: existing?.historySync || { state: 'waiting', processed: 0, total: null },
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
      session.lastError = null;
      emit(key, 'qr', { qrDataUrl: dataUrl });
    }

    if (connection === 'open') {
      session.status = 'connected';
      session.qrDataUrl = null;
      session.pairingCode = null;
      session.lastError = null;
      session.connectedAt = new Date().toISOString();
      session.retryCount = 0;

      try {
        const jid = jidNormalizedUser(sock.user.id);
        const profilePic = await sock.profilePictureUrl(jid, 'image').catch(() => null);
        const phone = phoneNumberValue(sock.user?.phoneNumber)
          || phoneNumberValue(sock.user?.pn)
          || phoneJid(sock.user?.id) || null;
        session.profile = {
          jid,
          name: sock.user.name || agent,
          phone,
          picture: profilePic
        };
      } catch (_) {
        session.profile = {
          jid: sock.user?.id,
          name: sock.user?.name || agent,
          phone: phoneNumberValue(sock.user?.phoneNumber)
            || phoneNumberValue(sock.user?.pn)
            || phoneJid(sock.user?.id) || null,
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
      const disconnectMessage = lastDisconnect?.error?.output?.payload?.message
        || lastDisconnect?.error?.message
        || (statusCode ? `Conexão encerrada (código ${statusCode}).` : 'A conexão foi encerrada antes de gerar o QR Code.');
      session.lastError = String(disconnectMessage).replace(/[\r\n]+/g, ' ').slice(0, 180);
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

  function publicContact(contact) {
    const jid = jidNormalizedUser(contact.id);
    const mappedJid = lidToPhone.get(contactKey(cid, sid, jid)) || jid;
    const direct = contactDirectory.get(contactKey(cid, sid, jid)) || {};
    const byPhone = contactDirectory.get(contactKey(cid, sid, mappedJid)) || {};
    const saved = { ...direct, ...byPhone, picture: byPhone.picture || direct.picture || null };
    const number = phoneJid(mappedJid);
    return {
      jid,
      name: cleanContactName(saved.name || contact.name || contact.notify || contact.verifiedName, number),
      number,
      picture: saved.picture || null
    };
  }

  // --- Contatos e endereços LID/número ---
  sock.ev.on('contacts.upsert', (contacts) => {
    rememberContacts(cid, sid, contacts);
    emit(key, 'contacts', { contacts: contacts.map(publicContact) });
  });
  sock.ev.on('contacts.update', (updates) => {
    const merged = updates.map((update) => {
      const jid = update.id ? jidNormalizedUser(update.id) : '';
      const previous = contactDirectory.get(contactKey(cid, sid, jid)) || {};
      return { ...previous, ...update, id: jid };
    }).filter((contact) => contact.id);
    rememberContacts(cid, sid, merged);
    emit(key, 'contacts', { contacts: merged.map(publicContact) });
  });
  sock.ev.on('chats.upsert', (chats) => {
    rememberChats(cid, sid, chats);
    emit(key, 'chat_state', { chats: chats.map((chat) => publicChat(cid, sid, jidNormalizedUser(chat.id), chat)) });
  });
  sock.ev.on('chats.update', (updates) => {
    rememberChats(cid, sid, updates);
    emit(key, 'chat_state', { chats: updates.filter((chat) => chat.id).map((chat) => publicChat(cid, sid, jidNormalizedUser(chat.id), chat)) });
  });
  sock.ev.on('chats.delete', (jids) => {
    const removed = (jids || []).map((jid) => jidNormalizedUser(typeof jid === 'string' ? jid : jid?.id)).filter(Boolean);
    for (const jid of removed) chatDirectory.delete(contactKey(cid, sid, jid));
    emit(key, 'chat_state', { deleted: removed });
  });
  sock.ev.on('groups.upsert', (groups) => {
    const chats = groups.map((group) => ({ ...group, id: group.id, subject: group.subject }));
    rememberChats(cid, sid, chats);
    emit(key, 'chat_state', { chats: chats.map((chat) => publicChat(cid, sid, jidNormalizedUser(chat.id), chat)) });
  });
  sock.ev.on('groups.update', (updates) => {
    const chats = updates.map((group) => ({ ...group, id: group.id, subject: group.subject }));
    rememberChats(cid, sid, chats);
    emit(key, 'chat_state', { chats: chats.map((chat) => publicChat(cid, sid, jidNormalizedUser(chat.id), chat)) });
  });
  sock.ev.on('lid-mapping.update', (mapping) => {
    rememberLidMappings(cid, sid, [mapping]);
    const lid = mapping?.lid;
    const phone = mapping?.pn || mapping?.phoneNumber;
    if (lid && phone) emit(key, 'contacts', { contacts: [{ jid: jidNormalizedUser(lid), number: phoneJid(phone) }] });
  });
  sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
    rememberLidPair(cid, sid, lid, jid);
    profileCache.delete(contactKey(cid, sid, lid));
    emit(key, 'contacts', { contacts: [{ jid: lid, number: phoneJid(jid) }] });
  });

  // --- Histórico completo recebido do WhatsApp ---
  sock.ev.on('messaging-history.set', async ({ messages: msgs = [], contacts = [], chats = [], lidPnMappings = [], isLatest, progress, syncType }) => {
    rememberContacts(cid, sid, contacts);
    rememberLidMappings(cid, sid, lidPnMappings);
    rememberChats(cid, sid, chats);
    if (contacts.length) emit(key, 'contacts', { contacts: contacts.map(publicContact) });

    const continuingSync = session.historySync?.state === 'syncing';
    session.historySync = {
      stationId: sid,
      state: 'syncing',
      startedAt: continuingSync ? session.historySync.startedAt : new Date().toISOString(),
      processed: continuingSync ? session.historySync.processed : 0,
      total: null,
      progress: Number.isFinite(progress) ? progress : null,
      syncType: syncType ?? null
    };
    emit(key, 'history_status', session.historySync);

    const historyChats = chats.filter((chat) => chat.id).map((chat) => ({
      jid: lidToPhone.get(contactKey(cid, sid, jidNormalizedUser(chat.id))) || jidNormalizedUser(chat.id),
      contactName: chat.subject || chat.name || contactDirectory.get(contactKey(cid, sid, jidNormalizedUser(chat.id)))?.name || null,
      isGroup: String(chat.id).endsWith('@g.us'),
      archived: Boolean(chat.archived),
      unreadCount: Number(chat.unreadCount) || 0,
      muteEndTime: chat.muteEndTime || null,
      lastMessage: '',
      lastMessageAt: chat.conversationTimestamp
        ? new Date(Number(chat.conversationTimestamp) * 1000).toISOString()
        : null
    }));
    for (let i = 0; i < historyChats.length; i += 100) {
      emit(key, 'history_chats', { chats: historyChats.slice(i, i + 100) });
    }

    const normalized = msgs.map((msg) => messageFromBaileys(msg, cid, sid, agent)).filter(Boolean);
    for (let i = 0; i < normalized.length; i += 100) {
      const batch = normalized.slice(i, i + 100);
      const accepted = await persistMessages(batch);
      session.historySync.processed += batch.length;
      if (accepted.length) emit(key, 'history_batch', { messages: accepted });
      emit(key, 'history_status', {
        ...session.historySync,
        progress: Number.isFinite(progress) ? progress : null
      });
    }

    if (isLatest) {
      session.historySync = {
        ...session.historySync,
        state: 'complete',
        completedAt: new Date().toISOString(),
        progress: 100
      };
      emit(key, 'history_complete', session.historySync);
    }
  });

  // --- Mensagens novas, recebidas ou enviadas por outros dispositivos ---
  sock.ev.on('messages.upsert', async ({ messages: msgs = [] }) => {
    const normalized = msgs.map((msg) => messageFromBaileys(msg, cid, sid, agent)).filter(Boolean);
    const accepted = await persistMessages(normalized);
    for (const event of accepted) {
      emit(key, 'message', event);
      emit(key, event.direction === 'outbound' ? 'message:outbound' : 'message:inbound', event);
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
      startSession(session.clientId, session.stationId, session.agent, { reconnect: true }).catch(() => {});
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

async function resolveRecipient(socket, value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('Informe um número ou uma conversa válida.');

  if (raw.endsWith('@g.us') || raw.endsWith('@lid')) return jidNormalizedUser(raw);
  const isPhoneJid = raw.endsWith('@s.whatsapp.net') || raw.endsWith('@c.us');
  const digits = isPhoneJid ? phoneJid(raw) : raw.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new Error('Número inválido. Use o DDI e o número, por exemplo 5511999999999.');
  }

  // Conversas e contatos já possuem JID validado pelo WhatsApp. Pular a
  // consulta onWhatsApp reduz a latência e evita falhas de rede no envio diário.
  if (isPhoneJid) return jidNormalizedUser(raw);

  const matches = await socket.onWhatsApp(digits);
  const match = matches?.find((item) => item.exists);
  if (!match?.jid) throw new Error('Esse número não foi encontrado no WhatsApp.');
  return jidNormalizedUser(match.jid);
}

/** Envia uma mensagem de texto em nome de uma sessão. */
async function sendText(clientId, stationId, to, text) {
  const cid = sanitizeId(clientId, 'clientId');
  const sid = sanitizeId(stationId, 'stationId');
  const key = sessionKey(cid, sid);
  const s = sessions.get(key);
  if (!s || s.status !== 'connected') throw new Error('Estação não conectada.');
  const jid = await resolveRecipient(s.socket, to);
  const sent = await s.socket.sendMessage(jid, { text });
  if (sent.key?.remoteJid?.endsWith('@lid') && sent.key?.remoteJidAlt) {
    rememberLidPair(cid, sid, sent.key.remoteJid, sent.key.remoteJidAlt);
  }
  // Mantém o nome do contato já conhecido (a mensagem enviada não traz pushName).
  const sentJid = sent.key?.remoteJid || jid;
  const alternateJid = sent.key?.remoteJidAlt || '';
  const remoteJid = sentJid.endsWith('@g.us')
    ? jidNormalizedUser(sentJid)
    : jidNormalizedUser(lidToPhone.get(contactKey(cid, sid, sentJid)) || normalizePhoneJid(alternateJid) || sentJid);
  const directory = contactDirectory.get(contactKey(cid, sid, sentJid))
    || contactDirectory.get(contactKey(cid, sid, remoteJid));
  const contactName = cleanContactName(directory?.name, phoneJid(remoteJid)) || null;
  const timestamp = sent.messageTimestamp
    ? new Date(Number(sent.messageTimestamp?.toNumber?.() ?? sent.messageTimestamp) * 1000).toISOString()
    : new Date().toISOString();
  const event = {
    id: sent.key.id,
    clientId: cid,
    stationId: sid,
    agent: s.agent,
    direction: 'outbound',
    remoteJid,
    key: sent.key ? {
      remoteJid: sentJid,
      id: sent.key.id,
      fromMe: true,
      ...(sent.key.participant ? { participant: jidNormalizedUser(sent.key.participant) } : {})
    } : null,
    messageTimestamp: sent.messageTimestamp?.toNumber?.() ?? sent.messageTimestamp ?? null,
    isGroup: remoteJid.endsWith('@g.us'),
    contact: phoneJid(remoteJid),
    contactName,
    text,
    messageType: 'conversation',
    timestamp
  };
  if (await persistMessage(event)) {
    emit(key, 'message', event);
    emit(key, 'message:outbound', event);
  }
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
  getContacts,
  getMessages,
  requestOlderHistory,
  modifyChat,
  getProfile,
  purgeMessages,
  resolveRecipient,
  subscribe,
  restoreAllSessions,
  saveSessionMeta,
  SESSIONS_DIR,
  _parseSessionKey: parseSessionKey
};
