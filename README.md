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
- Servidor com disco persistente (NÃO funciona em Vercel/serverless)

---

## 🚀 Deploy no Render (gratuito)

### 1. Criar o serviço

1. Acesse [render.com](https://render.com) → **New** → **Web Service**
2. Conecte o repositório **`imperiofarmserve`**
3. O Render detecta o `render.yaml` automaticamente — clique em **Apply**

### 2. Configurar variáveis de ambiente

No painel do serviço criado → **Environment**:

| Variável | Valor |
|---|---|
| `BAILEYS_SERVER_SECRET` | gere uma chave longa (ex: `openssl rand -base64 32`) |
| `PORT` | `10000` |
| `APP_BASE_URL` | `https://imperiodigitalfarm.vercel.app` |
| `SESSIONS_DIR` | `/var/data/sessions` |

### 3. Copiar a URL pública

Após o deploy, copie a URL do serviço (ex: `https://imperiofarm-baileys.onrender.com`).

### 4. Configurar na Vercel

No painel da Vercel → projeto `imperiodigitalfarm` → **Settings → Environment Variables**:

| Variável | Valor |
|---|---|
| `BAILEYS_SERVER_URL` | URL do passo 3 |
| `BAILEYS_SERVER_SECRET` | **a mesma chave do passo 2** |

Clique em **Redeploy**.

### Keep-alive automático

O servidor faz ping em si mesmo a cada 10 minutos usando `RENDER_EXTERNAL_URL` (definida automaticamente pelo Render), evitando que o serviço durma no plano gratuito.

---

## Instalação local

```bash
npm install
cp .env.example .env
# Edite .env com sua chave secreta
node src/server.js
```

## Deploy com PM2 (VPS)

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
| `PORT` | | Porta HTTP (padrão: 3001 local, 10000 no Render) |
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

| Evento | Payload |
|---|---|
| `status` | `{ stationId, status, profile, ... }` |
| `qr` | `{ qrDataUrl }` |
| `pairing_code` | `{ pairingCode }` |
| `connected` | `{ status, profile, connectedAt }` |
| `disconnected` | `{ status, reason }` |
| `message` | `{ id, stationId, direction, remoteJid, contact, text, timestamp }` |
