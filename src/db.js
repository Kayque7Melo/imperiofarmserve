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
  await query(`DELETE FROM ${SESSIONS_TABLE} WHERE client_id = $1 AND station_id = $2`, [clientId, stationId]);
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
  closePool
};
