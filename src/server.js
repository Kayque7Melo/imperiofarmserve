/**
 * Servidor Express do Baileys — Império Digital Farm
 *
 * Variáveis de ambiente obrigatórias:
 *   BAILEYS_SERVER_SECRET  — chave secreta compartilhada com o backend Vercel
 *   PORT                   — porta HTTP (padrão: 3001)
 *   SESSIONS_DIR           — pasta para persistência das sessões (padrão: ./sessions)
 *
 * Para iniciar:
 *   npm install && node src/server.js
 *
 * Para manter rodando em produção, use PM2:
 *   pm2 start src/server.js --name baileys-server
 */

const express = require('express');
const { restoreAllSessions } = require('./sessions');
const router = require('./routes');

const PORT = Number(process.env.PORT) || 3001;

if (!process.env.BAILEYS_SERVER_SECRET) {
  console.error('[server] BAILEYS_SERVER_SECRET não definida. O servidor recusará todas as requisições.');
}

const app = express();

// Parse JSON bodies
app.use(express.json({ limit: '2mb' }));

// CORS — aceita apenas do backend Vercel e do localhost em dev
app.use((req, res, next) => {
  const allowed = [
    process.env.APP_BASE_URL,
    'http://localhost:3000',
    'http://localhost:3001'
  ].filter(Boolean);
  const origin = req.headers.origin;
  if (!origin || allowed.some(a => origin.startsWith(a))) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// API routes
app.use('/api', router);

// 404 fallback
app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('[server] unhandled_error', err);
  res.status(500).json({ error: 'Erro interno do servidor.' });
});

app.listen(PORT, async () => {
  console.log(`[server] Baileys server rodando na porta ${PORT}`);
  console.log('[server] Restaurando sessões persistidas…');
  try {
    await restoreAllSessions();
    console.log('[server] Restauração concluída.');
  } catch (err) {
    console.error('[server] Erro ao restaurar sessões:', err.message);
  }

  // Keep-alive: faz ping em si mesmo a cada 10 minutos para não dormir no Render free tier.
  const selfUrl = process.env.RENDER_EXTERNAL_URL;
  if (selfUrl) {
    setInterval(() => {
      fetch(`${selfUrl}/api/health`)
        .then(() => console.log('[keep-alive] ping ok'))
        .catch(() => {});
    }, 10 * 60 * 1000);
    console.log(`[keep-alive] Ativo — ping a cada 10 min em ${selfUrl}`);
  }
});
