# Baileys Server — Império Digital Farm

Servidor Node.js de longa duração que gerencia sessões WhatsApp independentes por funcionário usando a biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys).

## ⚠️ Importante — Integração não oficial

O Baileys conecta ao WhatsApp via protocolo de sessão (igual ao WhatsApp Web), **não** via API oficial da Meta. Isso significa:

- Não exige assinatura ou pagamento por número.
- O WhatsApp pode banir números com uso automatizado abusivo.
- Recomendado para uso interno controlado (atendimento humano, sem spam).
- Use com responsabilidade. A Meta pode alterar o protocolo a qualquer momento.

## Requisitos

- Node.js ≥ 20
- Servidor com disco persistente (NÃO funciona em Vercel/serverless — precisa de VPS, Railway, Render, Fly.io, etc.)

## Instalação

```bash
npm install
cp .env.example .env
# Edite .env com sua chave secreta
node src/server.js
```

## Deploy recomendado

Use PM2 para manter o servidor rodando:

```bash
npm install -g pm2
pm2 start src/server.js --name baileys-server --restart-delay=3000
pm2 save
pm2 startup
```

## Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `BAILEYS_SERVER_SECRET` | ✅ | Chave secreta compartilhada com o backend Vercel |
| `PORT` | | Porta HTTP (padrão: 3001) |
| `SESSIONS_DIR` | | Pasta de sessões (padrão: ./sessions) |
| `APP_BASE_URL` | | URL do frontend Vercel (para CORS) |

## API

Todas as rotas exigem `Authorization: Bearer <BAILEYS_SERVER_SECRET>`.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/api/health` | Liveness check |
| GET | `/api/sessions` | Lista todas as sessões |
| GET | `/api/sessions/:id` | Info de uma sessão |
| POST | `/api/sessions/:id/start` | Inicia sessão `{ agent, phoneNumber? }` |
| POST | `/api/sessions/:id/logout` | Desconecta e apaga credenciais |
| POST | `/api/sessions/:id/send` | Envia mensagem `{ to, text }` |
| GET | `/api/sessions/:id/events` | SSE stream de eventos em tempo real |

## Eventos SSE

Conecte-se a `GET /api/sessions/:id/events` para receber eventos em tempo real:

| Evento | Payload |
|---|---|
| `status` | `{ stationId, status, profile, ... }` |
| `qr` | `{ qrDataUrl }` — novo QR Code disponível |
| `pairing_code` | `{ pairingCode }` — código de pareamento gerado |
| `connected` | `{ status, profile, connectedAt }` |
| `disconnected` | `{ status, reason }` |
| `message` | `{ id, stationId, direction, remoteJid, contact, text, timestamp }` |
| `message:inbound` | Igual a `message` para mensagens recebidas |
| `message:outbound` | Igual a `message` para mensagens enviadas |
