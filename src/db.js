/**
 * db.js — persistência segura das credenciais e sessões do WhatsApp em
 * PostgreSQL/Supabase.
 *
 * Por que banco de dados?
 *   O Render free-tier NÃO oferece disco persistente. Gravar as credenciais
 *   apenas em arquivo (como fazia o useMultiFileAuthState sobre /var/data)
 *   resulta em EACCES e perda de sessão a cada reinício. Aqui as credenciais e
 *   as chaves de sessão do Baileys são gravadas no Postgres, sobrevivendo a
 *   deploys, reinícios e reciclos de container.
 *
 * Isolamento:
 *   Toda leitura/escrita é particionada por (client_id, station_id) e usa
 *   consultas parametrizadas — é impossível uma sessão ler ou sobrescrever os
 *   dados de outro cliente.
 *
 * Configuração: variável DATABASE_URL (ou SUPABASE_DB_URL), no formato
 *   postgresql://usuario:senha@host:porta/banco
 */

const { Pool } = require('pg');
const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');

const SESSIONS_TABLE = 'baileys_sessions';
const KEYS_TABLE = 'baileys_auth_keys';
const MESSAGES_TABLE = 'baileys_messages';

let pool = null;
let dbReady = false;
let lastError = null;

function connectionString() {
  return process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || '';
}

function dbEnabled() {
  return Boolean(connectionString());
}

function dbStatus() {
  return { enabled: dbEnabled(), ready: dbReady, error: lastError };
}

function shouldUseSSL(url) {
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.DATABASE_SSL === 'true') return true;
  // Local dev não usa SSL; Supabase e a maioria dos provedores gerenciados exigem.
  return !/localhost|127\.0\.0\.1/.test(url);
}

function getPool() {
  if (pool) return pool;
  const url = connectionString();
  if (!url) return null;
  pool = new Pool({
    connectionString: url,
    ssl: shouldUseSSL(url) ? { rejectUnauthorized: false } : false,
    max: Number(process.env.DATABASE_POOL_MAX) || 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  pool.on('error', (err) => {
    console.error('[db] erro no pool idle:', err.message);
  });
  return pool;
}

async function query(text, params) {
  const p = getPool();
  if (!p) throw new Error('Banco de dados não configurado (DATABASE_URL ausente).');
  return p.query(text, params);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${SESSIONS_TABLE} (
  client_id     TEXT        NOT NULL,
  station_id    TEXT        NOT NULL,
  agent         TEXT,
  creds         TEXT,
  status        TEXT,
  phone         TEXT,
  "name"        TEXT,
  picture       TEXT,
  connected_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, station_id)
);

CREATE TABLE IF NOT EXISTS ${KEYS_TABLE} (
  client_id   TEXT        NOT NULL,
  station_id  TEXT        NOT NULL,
  type        TEXT        NOT NULL,
  key_id      TEXT        NOT NULL,
  value       TEXT        NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, station_id, type, key_id)
);

CREATE INDEX IF NOT EXISTS ${KEYS_TABLE}_session_idx
  ON ${KEYS_TABLE} (client_id, station_id);

CREATE TABLE IF NOT EXISTS ${MESSAGES_TABLE} (
  client_id     TEXT        NOT NULL,
  station_id    TEXT        NOT NULL,
  jid           TEXT        NOT NULL,
  message_id    TEXT        NOT NULL,
  direction     TEXT        NOT NULL,
  sender        TEXT,
  contact_name  TEXT,
  text          TEXT,
  message_type  TEXT,
  message_key   TEXT,
  message_timestamp BIGINT,
  timestamp     TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, station_id, message_id)
);

CREATE INDEX IF NOT EXISTS ${MESSAGES_TABLE}_chat_idx
  ON ${MESSAGES_TABLE} (client_id, station_id, jid, timestamp DESC);

ALTER TABLE ${MESSAGES_TABLE} ADD COLUMN IF NOT EXISTS message_key TEXT;
ALTER TABLE ${MESSAGES_TABLE} ADD COLUMN IF NOT EXISTS message_timestamp BIGINT;
`;

/**
 * Cria o schema (idempotente). Nunca derruba o servidor: em caso de falha,
 * registra o erro e o servidor opera em modo degradado (arquivo local).
 */
async function initDb() {
  if (!dbEnabled()) {
    lastError = 'DATABASE_URL não configurada';
    console.warn('[db] DATABASE_URL ausente — persistência em banco desativada.');
    return false;
  }
  try {
    await query(SCHEMA_SQL);
    await query('SELECT 1');
    dbReady = true;
    lastError = null;
    console.log('[db] PostgreSQL pronto para sessões do Baileys.');
    return true;
  } catch (err) {
    dbReady = false;
    lastError = err.message;
    console.error('[db] Falha ao inicializar schema:', err.message);
    return false;
  }
}

// ── credenciais ─────────────────────────────────────────────────────────────

async function getCredsRaw(clientId, stationId) {
  const { rows } = await query(
    `SELECT creds FROM ${SESSIONS_TABLE} WHERE client_id = $1 AND station_id = $2`,
    [clientId, stationId]
  );
  return rows[0]?.creds || null;
}

async function saveCreds(clientId, stationId, creds) {
  const serialized = JSON.stringify(creds, BufferJSON.replacer);
  await query(
    `INSERT INTO ${SESSIONS_TABLE} (client_id, station_id, creds, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (client_id, station_id)
     DO UPDATE SET creds = EXCLUDED.creds, updated_at = now()`,
    [clientId, stationId, serialized]
  );
}

// ── chaves do signal (auth keys) ─────────────────────────────────────────────

async function getKeys(clientId, stationId, type, ids) {
  const result = {};
  if (!Array.isArray(ids) || ids.length === 0) return result;
  for (const id of ids) result[id] = null;
  const { rows } = await query(
    `SELECT key_id, value FROM ${KEYS_TABLE}
      WHERE client_id = $1 AND station_id = $2 AND type = $3 AND key_id = ANY($4::text[])`,
    [clientId, stationId, type, ids]
  );
  for (const row of rows) {
    try {
      result[row.key_id] = JSON.parse(row.value, BufferJSON.reviver);
    } catch (_) {
      result[row.key_id] = null;
    }
  }
  return result;
}

async function setKeys(clientId, stationId, data) {
  const p = getPool();
  if (!p) throw new Error('Banco de dados não configurado.');
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    for (const [type, entries] of Object.entries(data || {})) {
      const toUpsert = [];
      const toDelete = [];
      for (const [id, value] of Object.entries(entries || {})) {
        if (value == null) toDelete.push(id);
        else toUpsert.push([id, JSON.stringify(value, BufferJSON.replacer)]);
      }
      for (const [id, json] of toUpsert) {
        await client.query(
          `INSERT INTO ${KEYS_TABLE} (client_id, station_id, type, key_id, value, updated_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (client_id, station_id, type, key_id)
           DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [clientId, stationId, type, id, json]
        );
      }
      if (toDelete.length) {
        await client.query(
          `DELETE FROM ${KEYS_TABLE}
            WHERE client_id = $1 AND station_id = $2 AND type = $3 AND key_id = ANY($4::text[])`,
          [clientId, stationId, type, toDelete]
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Auth state do Baileys apoiado em banco — substitui useMultiFileAuthState.
 */
async function usePostgresAuthState(clientId, stationId) {
  let creds;
  const raw = await getCredsRaw(clientId, stationId);
  if (raw) {
    creds = JSON.parse(raw, BufferJSON.reviver);
  } else {
    creds = initAuthCreds();
  }

  const state = {
    creds,
    keys: {
      get: (type, ids) => getKeys(clientId, stationId, type, ids),
      set: (data) => setKeys(clientId, stationId, data)
    }
  };

  return {
    state,
    saveCreds: () => saveCreds(clientId, stationId, state.creds)
  };
}

// ── metadados da sessão (agente, status, perfil) ────────────────────────────

async function upsertMeta(meta) {
  const { clientId, stationId, agent, status, phone, name, picture, connectedAt } = meta;
  await query(
    `INSERT INTO ${SESSIONS_TABLE}
       (client_id, station_id, agent, status, phone, "name", picture, connected_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (client_id, station_id)
     DO UPDATE SET
       agent        = COALESCE(EXCLUDED.agent, ${SESSIONS_TABLE}.agent),
       status       = COALESCE(EXCLUDED.status, ${SESSIONS_TABLE}.status),
       phone        = COALESCE(EXCLUDED.phone, ${SESSIONS_TABLE}.phone),
       "name"       = COALESCE(EXCLUDED."name", ${SESSIONS_TABLE}."name"),
       picture      = COALESCE(EXCLUDED.picture, ${SESSIONS_TABLE}.picture),
       connected_at = COALESCE(EXCLUDED.connected_at, ${SESSIONS_TABLE}.connected_at),
       updated_at   = now()`,
    [
      clientId, stationId, agent ?? null, status ?? null,
      phone ?? null, name ?? null, picture ?? null,
      connectedAt ? new Date(connectedAt) : null
    ]
  );
}

async function getMeta(clientId, stationId) {
  const { rows } = await query(
    `SELECT agent, status, phone, "name", picture, connected_at, updated_at
       FROM ${SESSIONS_TABLE} WHERE client_id = $1 AND station_id = $2`,
    [clientId, stationId]
  );
  return rows[0] || null;
}

/** Lista sessões com credenciais persistidas — usada na restauração automática. */
async function listStoredSessions() {
  const { rows } = await query(
    `SELECT client_id, station_id, agent
       FROM ${SESSIONS_TABLE}
      WHERE creds IS NOT NULL
      ORDER BY updated_at DESC`
  );
  return rows.map((r) => ({ clientId: r.client_id, stationId: r.station_id, agent: r.agent }));
}

async function deleteSession(clientId, stationId) {
  await query(`DELETE FROM ${KEYS_TABLE} WHERE client_id = $1 AND station_id = $2`, [clientId, stationId]);
  await query(`DELETE FROM ${MESSAGES_TABLE} WHERE client_id = $1 AND station_id = $2`, [clientId, stationId]);
  await query(`DELETE FROM ${SESSIONS_TABLE} WHERE client_id = $1 AND station_id = $2`, [clientId, stationId]);
}

// ── histórico de mensagens / lista de conversas ──────────────────────────────

/** Grava mensagens em lote, idempotente por (cliente, estação, id). */
async function saveMessages(messages) {
  const inserted = [];
  for (let offset = 0; offset < messages.length; offset += 400) {
    const batch = messages.slice(offset, offset + 400);
    if (!batch.length) continue;
    const { clientId, stationId } = batch[0];
    const payload = batch.map((msg) => ({
      jid: msg.jid,
      message_id: msg.messageId,
      direction: msg.direction,
      sender: msg.sender ?? null,
      contact_name: msg.contactName ?? null,
      text: msg.text ?? null,
      message_type: msg.messageType ?? null,
      message_key: msg.key ? JSON.stringify(msg.key) : null,
      message_timestamp: msg.messageTimestamp == null ? null : Number(msg.messageTimestamp),
      ts: msg.timestamp ?? null
    }));
    const { rows } = await query(
      `INSERT INTO ${MESSAGES_TABLE} AS stored
         (client_id, station_id, jid, message_id, direction, sender, contact_name, text, message_type, message_key, message_timestamp, timestamp)
       SELECT $2, $3, item.jid, item.message_id, item.direction, item.sender,
              item.contact_name, item.text, item.message_type, item.message_key, item.message_timestamp, COALESCE(item.ts, now())
         FROM jsonb_to_recordset($1::jsonb) AS item(
           jid text, message_id text, direction text, sender text,
           contact_name text, text text, message_type text, message_key text,
           message_timestamp bigint, ts timestamptz
         )
       ON CONFLICT (client_id, station_id, message_id) DO UPDATE SET
         jid = CASE
           WHEN stored.jid LIKE '%@lid' AND EXCLUDED.jid LIKE '%@s.whatsapp.net' THEN EXCLUDED.jid
           ELSE stored.jid
         END,
         contact_name = COALESCE(stored.contact_name, EXCLUDED.contact_name),
         message_key = COALESCE(stored.message_key, EXCLUDED.message_key),
         message_timestamp = COALESCE(stored.message_timestamp, EXCLUDED.message_timestamp)
       WHERE (stored.message_key IS NULL AND EXCLUDED.message_key IS NOT NULL)
          OR (stored.contact_name IS NULL AND EXCLUDED.contact_name IS NOT NULL)
          OR (stored.message_timestamp IS NULL AND EXCLUDED.message_timestamp IS NOT NULL)
          OR (stored.jid LIKE '%@lid' AND EXCLUDED.jid LIKE '%@s.whatsapp.net')
       RETURNING message_id`,
      [JSON.stringify(payload), clientId, stationId]
    );
    inserted.push(...rows.map((row) => row.message_id));
  }
  return inserted;
}

/** Compatibilidade para chamadas que persistem uma única mensagem. */
async function saveMessage(msg) {
  return (await saveMessages([msg])).length > 0;
}

/** Reassocia histórico salvo sob LID à conversa telefônica já resolvida. */
async function reassignMessagesJid(clientId, stationId, fromJid, toJid) {
  if (!fromJid || !toJid || fromJid === toJid) return 0;
  const result = await query(
    `UPDATE ${MESSAGES_TABLE} SET jid = $4
      WHERE client_id = $1 AND station_id = $2 AND jid = $3`,
    [clientId, stationId, fromJid, toJid]
  );
  return result.rowCount || 0;
}

/** Lista as conversas de uma estação (última mensagem por jid), mais recentes primeiro. */
async function listChats(clientId, stationId, limit = 100) {
  // Agrega por jid: última mensagem/direção/horário e o nome de contato mais
  // recente não nulo (a mensagem enviada por nós não traz nome, então pegamos
  // o último nome recebido para não perder o rótulo da conversa).
  const { rows } = await query(
    `SELECT jid,
            (array_agg(text ORDER BY timestamp DESC, message_id DESC))[1]      AS last_message,
            (array_agg(direction ORDER BY timestamp DESC, message_id DESC))[1] AS last_direction,
            (array_agg(message_id ORDER BY timestamp DESC, message_id DESC))[1] AS last_message_id,
            (array_agg(contact_name ORDER BY timestamp DESC, message_id DESC)
               FILTER (WHERE contact_name IS NOT NULL))[1]        AS contact_name,
            max(timestamp)                                        AS last_message_at
       FROM ${MESSAGES_TABLE}
      WHERE client_id = $1 AND station_id = $2
      GROUP BY jid
      ORDER BY max(timestamp) DESC
      LIMIT $3`,
    [clientId, stationId, limit]
  );
  return rows.map((r) => ({
    jid: r.jid,
    lastMessage: r.last_message,
    lastMessageId: r.last_message_id,
    lastDirection: r.last_direction,
    contactName: r.contact_name,
    lastMessageAt: r.last_message_at
  }));
}

/** Histórico de uma conversa, mais recentes primeiro. */
async function listMessages(clientId, stationId, jid, limit = 100, before = null, beforeId = null) {
  const { rows } = await query(
    `SELECT message_id, direction, jid, sender, contact_name, text, message_type, message_key, message_timestamp, timestamp
       FROM ${MESSAGES_TABLE}
      WHERE client_id = $1 AND station_id = $2 AND jid = $3
        AND ($4::timestamptz IS NULL OR timestamp < $4::timestamptz
             OR (timestamp = $4::timestamptz AND message_id < COALESCE($5, '')))
      ORDER BY timestamp DESC, message_id DESC
      LIMIT $6`,
    [clientId, stationId, jid, before, beforeId, limit]
  );
  return rows.map((r) => ({
    id: r.message_id,
    direction: r.direction,
    remoteJid: r.jid,
    contact: r.sender,
    contactName: r.contact_name,
    key: (() => { try { return JSON.parse(r.message_key || 'null'); } catch (_) { return null; } })(),
    messageTimestamp: r.message_timestamp == null ? null : Number(r.message_timestamp),
    text: r.text,
    messageType: r.message_type,
    timestamp: r.timestamp
  }));
}

/**
 * Remove mensagens já sincronizadas no banco local do desktop, liberando espaço
 * do Postgres. Aceita `ids` (lista de message_id), `jid` (toda a conversa) ou
 * `all` (tudo da estação). Retorna quantas linhas foram removidas.
 */
async function deleteMessages(clientId, stationId, { ids, jid, all } = {}) {
  if (all) {
    const r = await query(
      `DELETE FROM ${MESSAGES_TABLE} WHERE client_id = $1 AND station_id = $2`,
      [clientId, stationId]
    );
    return r.rowCount;
  }
  if (jid) {
    const r = await query(
      `DELETE FROM ${MESSAGES_TABLE} WHERE client_id = $1 AND station_id = $2 AND jid = $3`,
      [clientId, stationId, jid]
    );
    return r.rowCount;
  }
  if (Array.isArray(ids) && ids.length) {
    const r = await query(
      `DELETE FROM ${MESSAGES_TABLE}
        WHERE client_id = $1 AND station_id = $2 AND message_id = ANY($3::text[])`,
      [clientId, stationId, ids]
    );
    return r.rowCount;
  }
  return 0;
}

// ── estações (funcionários) registradas ──────────────────────────────────────
/** Lista todas as estações do cliente (mesmo as ainda não conectadas). */
async function listStations(clientId) {
  const { rows } = await query(
    `SELECT client_id, station_id, agent, status, phone, "name", picture, connected_at, updated_at
       FROM ${SESSIONS_TABLE}
      WHERE client_id = $1
      ORDER BY updated_at DESC NULLS LAST`,
    [clientId]
  );
  return rows.map((r) => ({
    clientId: r.client_id,
    stationId: r.station_id,
    agent: r.agent,
    status: r.status || 'disconnected',
    phone: r.phone,
    name: r.name,
    picture: r.picture,
    connectedAt: r.connected_at,
    updatedAt: r.updated_at
  }));
}

async function closePool() {
  if (pool) { await pool.end().catch(() => {}); pool = null; dbReady = false; }
}

module.exports = {
  dbEnabled,
  dbStatus,
  initDb,
  usePostgresAuthState,
  upsertMeta,
  getMeta,
  listStoredSessions,
  deleteSession,
  saveMessage,
  saveMessages,
  reassignMessagesJid,
  listChats,
  listMessages,
  deleteMessages,
  listStations,
  closePool
};
