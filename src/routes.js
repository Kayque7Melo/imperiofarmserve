/**
 * Express router — expõe a API REST do servidor Baileys.
 *
 * Autenticação: todas as rotas exigem o header
 *   Authorization: Bearer <BAILEYS_SERVER_SECRET>
 *
 * Rotas:
 *   GET  /sessions              — lista todas as sessões ativas
 *   GET  /sessions/:id          — info de uma sessão
 *   POST /sessions/:id/start    — inicia/restaura sessão { agent, phoneNumber? }
 *   POST /sessions/:id/logout   — desconecta e apaga credenciais
 *   POST /sessions/:id/send     — envia mensagem { to, text }
 *   GET  /sessions/:id/events   — SSE stream de eventos em tempo real
 *   GET  /health                — liveness check
 */

const { Router } = require('express');
const {
  startSession,
  logoutSession,
  sendText,
  sessionInfo,
  allSessions,
  subscribe,
  saveSessionMeta
} = require('./sessions');

const router = Router();

// ----- Auth middleware -----
function auth(req, res, next) {
  const secret = process.env.BAILEYS_SERVER_SECRET;
  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!secret || !supplied || secret !== supplied) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  next();
}

router.use(auth);

// ----- Health -----
router.get('/health', (_req, res) => {
  res.json({ ok: true, sessions: allSessions().length, ts: new Date().toISOString() });
});

// ----- List sessions -----
router.get('/sessions', (_req, res) => {
  res.json({ sessions: allSessions() });
});

// ----- Single session info -----
router.get('/sessions/:id', (req, res) => {
  const info = sessionInfo(req.params.id);
  if (!info) return res.status(404).json({ error: 'Sessão não encontrada.' });
  res.json({ session: info });
});

// ----- Start session -----
router.post('/sessions/:id/start', async (req, res) => {
  const stationId = req.params.id;
  const { agent, phoneNumber } = req.body || {};
  if (!agent || typeof agent !== 'string' || !agent.trim()) {
    return res.status(400).json({ error: 'O campo agent é obrigatório.' });
  }
  try {
    saveSessionMeta(stationId, agent.trim());
    const info = await startSession(stationId, agent.trim(), { phoneNumber });
    res.json({ session: info });
  } catch (err) {
    console.error('[routes] start_session_error', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ----- Logout -----
router.post('/sessions/:id/logout', async (req, res) => {
  try {
    const done = await logoutSession(req.params.id);
    res.json({ ok: done });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- Send message -----
router.post('/sessions/:id/send', async (req, res) => {
  const { to, text } = req.body || {};
  if (!to || !text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Os campos to e text são obrigatórios.' });
  }
  try {
    const event = await sendText(req.params.id, to, text.trim());
    res.json({ event });
  } catch (err) {
    console.error('[routes] send_error', err.message);
    res.status(err.message.includes('conectada') ? 503 : 500).json({ error: err.message });
  }
});

// ----- SSE event stream -----
router.get('/sessions/:id/events', (req, res) => {
  const stationId = req.params.id;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Send a keep-alive comment every 25 s
  const keepAlive = setInterval(() => { res.write(': ping\n\n'); }, 25000);

  const unsubscribe = subscribe(stationId, (eventName, payload) => {
    // Don't forward the full raw Baileys message object (too large)
    const safe = { ...payload };
    delete safe.raw;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(safe)}\n\n`);
  });

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });

  // Send current session state immediately
  const info = sessionInfo(stationId);
  if (info) res.write(`event: status\ndata: ${JSON.stringify(info)}\n\n`);
});

module.exports = router;
