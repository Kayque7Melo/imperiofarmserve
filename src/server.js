/**
 * Servidor Express do Baileys — Império Digital Farm
 *
 * Variáveis de ambiente:
 *   BAILEYS_SERVER_SECRET  — chave secreta compartilhada com o backend Vercel (obrigatória)
 *   PORT                   — porta HTTP (padrão: 3001; Render injeta automaticamente)
 *   HOST                   — interface de escuta (padrão: 0.0.0.0)
 *   SESSIONS_DIR           — pasta para persistência local (fallback: /tmp/sessions)
 *   DATABASE_URL           — conexão PostgreSQL/Supabase (persistência durável das sessões)
 *   APP_BASE_URL           — URL do frontend Vercel (para CORS)
 *   BAILEYS_MAX_RECONNECT  — máximo de tentativas de reconexão (padrão: 5)
 *   RENDER_EXTERNAL_URL    — preenchida pelo Render; usada para o keep-alive
 *
 * Para iniciar:
 *   npm install && node src/server.js
 */

const express = require('express');
const { restoreAllSessions, SESSIONS_DIR } = require('./sessions');
const db = require('./db');
const router = require('./routes');

const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || '0.0.0.0';

if (!process.env.BAILEYS_SERVER_SECRET) {
  console.error('[server] BAILEYS_SERVER_SECRET não definida. O servidor recusará todas as requisições autenticadas.');
}

const app = express();
app.disable('x-powered-by');

// Parse JSON bodies
app.use(express.json({ limit: '2mb' }));

// CORS — aceita apenas o backend Vercel e o localhost em dev.
app.use((req, res, next) => {
  const allowed = [
    process.env.APP_BASE_URL,
    'http://localhost:3000',
    'http://localhost:3001'
  ].filter(Boolean);
  const origin = req.headers.origin;
  const originAllowed = allowed.some((candidate) => {
    try { return new URL(candidate).origin === origin; } catch (_) { return false; }
  });
  if (!origin || originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Client-Id');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Health check público na raiz (usado pelo Render e por monitoramento externo).
app.get('/health', router.health);

// API
app.use('/api', router);

// 404 fallback
app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[server] unhandled_error', err);
  res.status(500).json({ error: 'Erro interno do servidor.' });
});

const server = app.listen(PORT, HOST, async () => {
  console.log(`[server] Baileys server rodando em http://${HOST}:${PORT}`);
  console.log(`[server] Diretório de sessões: ${SESSIONS_DIR}`);

  // Inicializa a persistência em banco (se configurada) antes de restaurar.
  await db.initDb();

  console.log('[server] Restaurando sessões persistidas…');
  try {
    const count = await restoreAllSessions();
    console.log(`[server] Restauração concluída (${count} sessão(ões)).`);
  } catch (err) {
    console.error('[server] Erro ao restaurar sessões:', err.message);
  }

  // Keep-alive: faz ping em si mesmo a cada 10 minutos para não dormir no Render free tier.
  const selfUrl = process.env.RENDER_EXTERNAL_URL;
  if (selfUrl) {
    setInterval(() => {
      fetch(`${selfUrl}/health`)
        .then(() => console.log('[keep-alive] ping ok'))
        .catch(() => {});
    }, 10 * 60 * 1000);
    console.log(`[keep-alive] Ativo — ping a cada 10 min em ${selfUrl}`);
  }
});

// Encerramento gracioso (o Render envia SIGTERM ao reciclar o container).
async function shutdown(signal) {
  console.log(`[server] recebido ${signal}, encerrando…`);
  server.close(async () => {
    await db.closePool();
    process.exit(0);
  });
  // Garante saída mesmo se conexões abertas impedirem o close.
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
