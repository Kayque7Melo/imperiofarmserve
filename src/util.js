/**
 * util.js — utilitários compartilhados: sanitização de identificadores,
 * chave canônica de sessão e resolução de diretório gravável.
 *
 * Regras de isolamento:
 *   - clientId e stationId são usados como parte de chaves de banco e caminhos
 *     de arquivo. Por isso são rigorosamente validados (allow-list) para impedir
 *     path traversal (ex.: "../../outra-sessao") e acesso cruzado entre clientes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Caracteres permitidos: letras, números, ponto, hífen e underline.
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Valida e normaliza um identificador (clientId ou stationId).
 * Lança um erro explícito quando inválido — nunca permite silenciosamente.
 */
function sanitizeId(value, field = 'id') {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error(`O campo ${field} é obrigatório.`);
  if (!ID_PATTERN.test(raw)) {
    throw new Error(
      `O campo ${field} contém caracteres inválidos (use apenas letras, números, ".", "-" e "_", até 64 caracteres).`
    );
  }
  // Defesa extra contra traversal mesmo que o padrão acima já bloqueie "/" e "\".
  if (raw === '.' || raw === '..' || raw.includes('/') || raw.includes('\\')) {
    throw new Error(`O campo ${field} é inválido.`);
  }
  return raw;
}

/** Chave canônica e opaca de uma sessão (usada em Map e listeners). */
function sessionKey(clientId, stationId) {
  return `${clientId}::${stationId}`;
}

/** Divide a chave canônica novamente em clientId/stationId. */
function parseSessionKey(key) {
  const idx = String(key).indexOf('::');
  if (idx === -1) return { clientId: 'default', stationId: String(key) };
  return { clientId: key.slice(0, idx), stationId: key.slice(idx + 2) };
}

/** Limite de tentativas de reconexão automática (padrão: 5). */
function maxReconnectAttempts() {
  const parsed = Number(process.env.BAILEYS_MAX_RECONNECT);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5;
}

/**
 * Testa se `dir` pode ser criado e escrito; retorna true/false.
 */
function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Resolve o diretório de sessões.
 *
 * Ordem de preferência:
 *   1. process.env.SESSIONS_DIR (quando configurado)
 *   2. diretório padrão ./sessions ao lado do pacote
 *   3. fallback temporário em /tmp/sessions (os.tmpdir() em outras plataformas)
 *
 * O fallback em /tmp é essencial no Render free-tier, onde não existe disco
 * persistente: o mkdir em /var/data/sessions falha com EACCES. Nesse cenário a
 * durabilidade real fica a cargo do PostgreSQL (ver src/db.js).
 */
function resolveSessionsDir() {
  const tmpFallback = process.env.SESSIONS_FALLBACK_DIR || path.join(os.tmpdir(), 'sessions');
  const candidates = [
    process.env.SESSIONS_DIR,
    path.join(__dirname, '..', 'sessions'),
    tmpFallback
  ].filter(Boolean);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (isWritableDir(resolved)) {
      if (resolved === path.resolve(tmpFallback)) {
        console.warn(`[sessions] usando diretório temporário não persistente: ${resolved}`);
      }
      return resolved;
    }
    console.warn(`[sessions] diretório indisponível, tentando o próximo: ${resolved}`);
  }

  // Último recurso — se nem /tmp for gravável, falha de forma explícita.
  throw new Error('Nenhum diretório de sessões gravável disponível.');
}

module.exports = {
  sanitizeId,
  sessionKey,
  parseSessionKey,
  maxReconnectAttempts,
  resolveSessionsDir,
  isWritableDir
};
