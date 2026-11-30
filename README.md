# Baileys Server — Império Digital Farm

Servidor Node.js de longa duração que gerencia sessões WhatsApp independentes por funcionário usando a biblioteca [Baileys](https://github.com/WhiskeySockets/Baileys).

## ⚠️ Importante — Integração não oficial

O Baileys conecta ao WhatsApp via protocolo de sessão (igual ao WhatsApp Web), **não** via API oficial da Meta. Isso significa:

- Não exige assinatura ou pagamento por número.
- O WhatsApp pode banir números com uso automatizado abusivo.
- Recomendado para uso interno controlado (atendimento humano, sem spam).
- Use com responsabilidade. A Meta pode alterar o protocolo a qualquer momento.

## Requisitos

- **Node.js 22 LTS** (fixado em `.node-version`)
- Servidor de longa duração (NÃO funciona em Vercel/serverless)
- **PostgreSQL/Supabase** para persistência durável das sessões (recomendado em produção)

---

## 🔐 Resumo do que foi corrigido

| Problema | Solução |
|---|---|
| `EACCES: permission denied, mkdir '/var/data/sessions'` (Render free não tem disco) | Diretório de sessões configurável + fallback automático para `/tmp/sessions` |
| Sessões perdidas a cada reinício/deploy | Credenciais e chaves persistidas no PostgreSQL/Supabase |
| Acesso cruzado entre sessões | Isolamento por `clientId` + `stationId`, sanitização anti path-traversal e partição no banco |
| Vulnerabilidade **GHSA-qvv5-jq5g-4cgg** no Baileys | Atualizado para `^6.7.24` (corrigida em `>= 6.7.22`) |
| Autenticação fraca | Comparação **timing-safe** contra `BAILEYS_SERVER_SECRET` em todas as rotas |
| Reconexão infinita | Reconexão automática com **backoff exponencial** e limite (`BAILEYS_MAX_RECONNECT`) |
| Sem health check para o Render | Endpoint público `GET /health` |

---

## 🚀 Deploy no Render (gratuito)

### 1. (Recomendado) Criar o banco no Supabase

1. Crie um projeto em [supabase.com](https://supabase.com).
2. Em **Project Settings → Database → Connection string**, copie a URL do **Connection pooling** (porta `6543`):
   `postgresql://postgres.<ref>:<senha>@aws-0-<região>.pooler.supabase.com:6543/postgres`
3. Guarde essa string — será a variável `DATABASE_URL`.

> O servidor cria as tabelas automaticamente na primeira inicialização (`baileys_sessions` e `baileys_auth_keys`). Não é necessário rodar migrações manualmente.

### 2. Criar o serviço no Render

1. Acesse [render.com](https://render.com) → **New** → **Web Service**
2. Conecte o repositório **`imperiofarmserve`**
3. O Render detecta o `render.yaml` automaticamente — clique em **Apply**

### 3. Configurar variáveis de ambiente

No painel do serviço criado → **Environment**:

| Variável | Valor |
|---|---|
| `BAILEYS_SERVER_SECRET` | gere uma chave longa (ex: `openssl rand -base64 32`) |
| `DATABASE_URL` | string de conexão do Supabase (passo 1) |
| `APP_BASE_URL` | `https://imperiodigitalfarm.vercel.app` |
| `SESSIONS_DIR` | `/tmp/sessions` |
| `BAILEYS_MAX_RECONNECT` | `5` |

> `PORT` e `NODE_VERSION` são definidos automaticamente pelo Render (`render.yaml`). O servidor escuta em `0.0.0.0` na porta de `process.env.PORT`.

### 4. Copiar a URL pública

Após o deploy, copie a URL do serviço (ex: `https://imperiofarmserve.onrender.com`) e valide o health check:

```bash
curl https://imperiofarmserve.onrender.com/health
# => {"ok":true,"uptime":...,"sessions":0,"db":{"enabled":true,"ready":true},...}
```

### 5. Configurar na Vercel

No painel da Vercel → projeto `imperiodigitalfarm` → **Settings → Environment Variables**:

| Variável | Valor |
|---|---|
| `BAILEYS_SERVER_URL` | URL do passo 4 |
| `BAILEYS_SERVER_SECRET` | **a mesma chave do passo 3** |

Clique em **Redeploy**.

### Keep-alive automático

O servidor faz ping em si mesmo a cada 10 minutos usando `RENDER_EXTERNAL_URL` (definida automaticamente pelo Render), evitando que o serviço durma no plano gratuito.

---

## Instalação local

```bash
npm install
cp .env.example .env
# Edite .env com sua chave secreta e, se quiser, DATABASE_URL
node src/server.js
```

Sem `DATABASE_URL`, o servidor usa o diretório local `SESSIONS_DIR` (ou `/tmp/sessions` como fallback) — suficiente para testes, mas as sessões não sobrevivem a reinícios.

## Testes

```bash
npm test
```

Cobrem a sanitização de identificadores (anti path-traversal) e o isolamento entre clientes.

## Deploy com PM2 (VPS)

```bash
npm install -g pm2
pm2 start src/server.js --name baileys-server --restart-delay=3000
pm2 save
pm2 startup
```

---

## Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `BAILEYS_SERVER_SECRET` | ✅ | Chave secreta compartilhada com o backend Vercel |
| `DATABASE_URL` | recomendado | Conexão PostgreSQL/Supabase (persistência durável) |
| `SUPABASE_DB_URL` | | Alias de `DATABASE_URL` |
| `DATABASE_SSL` | | `true`/`false` — força SSL (auto por padrão fora de localhost) |
| `DATABASE_POOL_MAX` | | Máximo de conexões do pool (padrão: 5) |
| `PORT` | | Porta HTTP (padrão: 3001; Render injeta automaticamente) |
| `HOST` | | Interface de escuta (padrão: `0.0.0.0`) |
| `SESSIONS_DIR` | | Pasta local de sessões (padrão: `./sessions`) |
| `SESSIONS_FALLBACK_DIR` | | Fallback se `SESSIONS_DIR` não for gravável (padrão: `os.tmpdir()/sessions`) |
| `BAILEYS_MAX_RECONNECT` | | Máximo de tentativas de reconexão (padrão: 5) |
| `APP_BASE_URL` | | URL do frontend Vercel (para CORS) |

---

## Persistência e isolamento

- **Sem disco, sem problema.** No Render free tier não há disco persistente; gravar em `/var/data` falhava com `EACCES`. Agora o diretório é resolvido em tempo de execução e cai automaticamente para `/tmp/sessions`, enquanto a **durabilidade real fica no PostgreSQL**.
- **Isolamento por cliente.** Cada sessão é identificada por `(clientId, stationId)`. As credenciais, as chaves do sinal e os metadados são particionados no banco por esses dois campos; os arquivos (quando usados) ficam em `SESSIONS_DIR/clients/<clientId>/<stationId>`.
- **Anti path-traversal.** `clientId` e `stationId` são validados por allow-list (`[A-Za-z0-9._-]`, até 64 caracteres). Valores como `../../outra-sessao` são rejeitados com HTTP 400.
- **Restauração automática.** Ao iniciar, o servidor lê todas as sessões com credenciais persistidas no banco (ou no disco, em modo local) e as reconecta automaticamente.

## Reconexão

Quando a conexão cai (e não é um `logout`), o servidor tenta reconectar automaticamente com backoff exponencial (2s → 4s → 8s → 16s → 30s), até `BAILEYS_MAX_RECONNECT` tentativas. Ao esgotar, a sessão passa para o status `failed`. Um novo `POST /sessions/:id/start` reinicia o ciclo.

## API

Todas as rotas (exceto `/health`) exigem `Authorization: Bearer <BAILEYS_SERVER_SECRET>`.

O cliente pode ser informado por header `X-Client-Id`, query `?clientId=` ou body `{ clientId }` (padrão: `default`).

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | Liveness/readiness público (sem segredo) |
| GET | `/api/health` | Liveness/readiness (público) |
| GET | `/api/sessions` | Lista todas as sessões do cliente |
| GET | `/api/sessions/:id` | Info de uma sessão |
| POST | `/api/sessions/:id/start` | Inicia sessão `{ agent, phoneNumber? }` |
| POST | `/api/sessions/:id/logout` | Desconecta e apaga credenciais |
| POST | `/api/sessions/:id/send` | Envia mensagem `{ to, text }` |
| GET | `/api/sessions/:id/events` | SSE stream de eventos em tempo real |

## Eventos SSE

| Evento | Payload |
|---|---|
| `status` | `{ clientId, stationId, status, profile, ... }` |
| `qr` | `{ qrDataUrl }` |
| `pairing_code` | `{ pairingCode }` |
| `connected` | `{ status, profile, connectedAt }` |
| `disconnected` | `{ status, reason, attempts? }` |
| `message` | `{ id, clientId, stationId, direction, remoteJid, contact, text, timestamp }` |
