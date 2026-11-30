/**
 * Express router — expõe a API REST do servidor Baileys.
 *
 * Autenticação: todas as rotas exigem o header
 *   Authorization: Bearer <BAILEYS_SERVER_SECRET>
 *
 * Isolamento por cliente:
 *   O cliente pode ser informado via header `X-Client-Id`, query `?clientId=`
 *   ou body `{ clientId }`. Quando omitido, usa-se "default". Cada sessão vive
 *   em um espaço isolado (clientId + stationId), impossibilitando acesso cruzado.
 *
 * Rotas:
 *   GET  /health                — liveness/readiness (público, sem segredo)
 *   GET  /stations              — funcionários/estações registrados
 *   GET  /sessions              — lista todas as sessões ativas
 *   GET  /sessions/:id          — info de uma sessão
 *   GET  /sessions/:id/chats    — conversas de uma estação
 *   GET  /sessions/:id/messages — histórico de uma conversa (?jid=)
 *   POST /sessions/:id/register — registra o funcionário/estação sem conectar
 *   POST /sessions/:id/start    — inicia/restaura sessão { agent, phoneNumber? }
 *   POST /sessions/:id/logout   — desconecta e apaga credenciais
 *   POST /sessions/:id/send     — envia mensagem { to, text }
 *   GET  /sessions/:id/events   — SSE stream de eventos em tempo real
 */

const crypto = require('crypto');
const { Router } = require('express');
const {
  startSession,
  logoutSession,
  sendText,
  sessionInfo,
  allSessions,
  listStations,
  getChats,
  getMessages,
  subscribe,
  saveSessionMeta
} = require('./sessions');
const { sanitizeId } = require('./util');
const db = require('./db');

const router = Router();

// ----- Auth middleware (comparação timing-safe) -----
function auth(req, res, next) {
  const secret = process.env.BAILEYS_SERVER_SECRET;
  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!secret || !supplied) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  const left = Buffer.from(secret);
  const right = Buffer.from(supplied);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  next();
}

// ----- Health (público — usado pelo health check do Render e keep-alive) -----
function health(_req, res) {
  const dbStatus = db.dbStatus();
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    sessions: allSessions().length,
    db: { enabled: dbStatus.enabled, ready: dbStatus.ready },
    version: require('../package.json').version,
    ts: new Date().toISOString()
  });
}

// Health público antes do middleware de auth.
router.get('/health', health);

// Todas as rotas restantes exigem o segredo compartilhado.
router.use(auth);

/**
 * Extrai e valida o clientId da requisição.
 * Retorna null (e responde 400) quando inválido.
 */
function clientIdOf(req, res) {
  const raw =
    req.headers['x-client-id'] ||
    req.query?.clientId ||
    req.body?.clientId ||
    'default';
  try {
    return sanitizeId(raw, 'clientId');
  } catch (err) {
    res.status(400).json({ error: err.message });
    return null;
  }
}

// ----- Lista de sessões -----
router.get('/sessions', (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  res.json({ sessions: allSessions(clientId) });
});

// ----- Info de uma sessão -----
router.get('/sessions/:id', (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  try {
    const info = sessionInfo(clientId, req.params.id);
    if (!info) return res.status(404).json({ error: 'Sessão não encontrada.' });
    res.json({ session: info });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ----- Lista de funcionários/estações (inclui as ainda não conectadas) -----
router.get('/stations', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  try {
    res.json({ stations: await listStations(clientId) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ----- Conversas de uma estação -----
router.get('/sessions/:id/chats', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query?.limit) || 100));
    res.json({ chats: await getChats(clientId, req.params.id, limit) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ----- Histórico de mensagens de uma conversa -----
router.get('/sessions/:id/messages', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  const jid = String(req.query?.jid || '');
  if (!jid) return res.status(400).json({ error: 'O campo jid é obrigatório.' });
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query?.limit) || 100));
    res.json({ messages: await getMessages(clientId, req.params.id, jid, limit) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ----- Registrar funcionário/estação (sem conectar ainda) -----
router.post('/sessions/:id/register', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  const { agent } = req.body || {};
  if (!agent || typeof agent !== 'string' || !agent.trim()) {
    return res.status(400).json({ error: 'O campo agent é obrigatório.' });
  }
  try {
    await saveSessionMeta(clientId, req.params.id, agent.trim());
    res.status(201).json({ ok: true, stationId: req.params.id, agent: agent.trim() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ----- Iniciar sessão -----
router.post('/sessions/:id/start', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  const stationId = req.params.id;
  const { agent, phoneNumber } = req.body || {};
  if (!agent || typeof agent !== 'string' || !agent.trim()) {
    return res.status(400).json({ error: 'O campo agent é obrigatório.' });
  }
  try {
    await saveSessionMeta(clientId, stationId, agent.trim());
    const info = await startSession(clientId, stationId, agent.trim(), { phoneNumber });
    res.json({ session: info });
  } catch (err) {
    console.error('[routes] start_session_error', err.message);
    res.status(400).json({ error: err.message });
  }
});

// ----- Logout -----
router.post('/sessions/:id/logout', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  try {
    const done = await logoutSession(clientId, req.params.id);
    res.json({ ok: done });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ----- Enviar mensagem -----
router.post('/sessions/:id/send', async (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  const { to, text } = req.body || {};
  if (!to || !text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Os campos to e text são obrigatórios.' });
  }
  try {
    const event = await sendText(clientId, req.params.id, to, text.trim());
    res.json({ event });
  } catch (err) {
    console.error('[routes] send_error', err.message);
    res.status(err.message.includes('conectada') ? 503 : 400).json({ error: err.message });
  }
});

// ----- SSE stream de eventos -----
router.get('/sessions/:id/events', (req, res) => {
  const clientId = clientIdOf(req, res);
  if (!clientId) return;
  const stationId = req.params.id;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const keepAlive = setInterval(() => { res.write(': ping\n\n'); }, 25000);

  const unsubscribe = subscribe(clientId, stationId, (eventName, payload) => {
    // Não encaminha o objeto bruto do Baileys (grande demais).
    const safe = { ...payload };
    delete safe.raw;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(safe)}\n\n`);
  });

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });

  try {
    const info = sessionInfo(clientId, stationId);
    if (info) res.write(`event: status\ndata: ${JSON.stringify(info)}\n\n`);
  } catch (_) {}
});

module.exports = router;
module.exports.health = health;
