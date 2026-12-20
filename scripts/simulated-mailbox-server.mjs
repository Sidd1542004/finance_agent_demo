// The API server with a SIMULATED Gmail mailbox, for the browser test of Simple
// mode's "Check the mailbox now" (scripts/demo-path.mjs). Local only: it refuses
// anything but a local database with DEMO_MODE=true. Nothing reaches Google: the
// mailbox is a list in memory, connected read-only like a real one, and the sync,
// its role and permission checks, the reader and the agent are the real ones.
//
// Usage, in the shell set up as in scripts/demo-path.mjs (MONGODB_URI etc.):
//   node scripts/simulated-mailbox-server.mjs server
// Control (127.0.0.1 only, port MAILBOX_CONTROL_PORT, default 4010):
//   POST /connect                                  connect the simulated mailbox (again)
//   POST /add  { "file", "filename", "from" }      an email with that PDF attached arrives
//   POST /clear                                    empty the mailbox

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.argv[2] || 'server');
const S = pathToFileURL(ROOT).href + '/';
const ACCOUNT = 'accounts-payable@simulated.example';

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(process.env.MONGODB_URI || '')) throw new Error('refusing: MONGODB_URI is not a local database');
// The simulated mailbox, set before the configuration is read (server/.env does not override these).
Object.assign(process.env, {
  INGESTION_PROVIDERS: 'gmail',
  GMAIL_CLIENT_ID: 'simulated',
  GMAIL_CLIENT_SECRET: 'simulated',
  GMAIL_LABEL: 'INBOX',
  INGESTION_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  APP_URL: process.env.APP_URL || 'http://localhost:4173',
});

const { config } = await import(S + 'src/config.js');
if (config.mongoUri !== process.env.MONGODB_URI || !config.demoMode) throw new Error('refusing: not the local demo database with DEMO_MODE=true');
const { app, ensureDatabase } = await import(S + 'src/app.js');
await ensureDatabase();
const { configureIngestion } = await import(S + 'src/services/ingestion.js');
const { createSealer } = await import(S + 'src/ingestion/secrets.js');
const { GMAIL_SCOPES } = await import(S + 'src/ingestion/providers/gmail.js');
const { IngestionSource } = await import(S + 'src/models/index.js');

const inbox = [];
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Google's token endpoint and the Gmail API calls the provider makes, answered from `inbox`. */
async function simulatedGoogle(url) {
  const u = new URL(url);
  if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') return json(200, { access_token: 'simulated-access', expires_in: 3600, scope: GMAIL_SCOPES.join(' ') });
  if (u.host === 'oauth2.googleapis.com' && u.pathname === '/revoke') return json(200, {});
  if (u.host !== 'gmail.googleapis.com') return json(404, { error: { message: `not simulated: ${u.host}` } });
  const p = u.pathname.replace('/gmail/v1/users/me', '');
  const find = (id) => inbox.find((m) => m.id === decodeURIComponent(id));
  if (p === '/profile') return json(200, { emailAddress: ACCOUNT });
  if (p === '/messages') return json(200, { messages: inbox.map((m) => ({ id: m.id })) });
  let m = p.match(/^\/messages\/([^/]+)\/attachments\/([^/]+)$/);
  if (m) {
    const msg = find(m[1]);
    return msg ? json(200, { data: msg.data.toString('base64url'), size: msg.data.length }) : json(404, { error: { message: 'Not Found' } });
  }
  m = p.match(/^\/messages\/([^/]+)$/);
  if (m) {
    const msg = find(m[1]);
    if (!msg) return json(404, { error: { message: 'Not Found' } });
    return json(200, {
      id: msg.id,
      internalDate: String(msg.at),
      payload: {
        headers: [
          { name: 'From', value: msg.from },
          { name: 'Subject', value: msg.subject },
        ],
        parts: [
          {
            partId: '1',
            mimeType: 'application/pdf',
            filename: msg.filename,
            headers: [{ name: 'Content-Disposition', value: `attachment; filename="${msg.filename}"` }],
            body: { attachmentId: 'att-1', size: msg.data.length },
          },
        ],
      },
    });
  }
  return json(404, { error: { message: `not simulated: ${p}` } });
}

configureIngestion({ fetchImpl: simulatedGoogle });

async function connect() {
  await IngestionSource.updateOne(
    { _id: 'gmail' },
    {
      $set: {
        status: 'connected',
        enabled: false, // checked by hand ("Check the mailbox now"), not polled
        account: ACCOUNT,
        credentials: createSealer(config.ingestion.encryptionKey).seal('simulated-refresh-token'),
        scopes: GMAIL_SCOPES,
        connectedBy: 'Simulated mailbox',
        connectedAt: new Date(),
        lastError: null,
        cursor: null,
        lock: null,
      },
    },
    { upsert: true },
  );
}
await connect();

// The built dashboard on the same port, as server/src/index.js serves it (npm run build --prefix client first).
const dist = path.resolve(ROOT, '..', 'client', 'dist');
if (fs.existsSync(path.join(dist, 'index.html'))) {
  const { default: express } = await import(S + 'node_modules/express/index.js');
  app.use(express.static(dist));
  app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.listen(config.port, () => console.log(`API with a simulated Gmail mailbox (${ACCOUNT}) on http://localhost:${config.port}`));

const control = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const reply = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    try {
      if (req.method !== 'POST') return reply(405, { error: 'POST only' });
      if (req.url === '/connect') {
        await connect();
        return reply(200, { connected: ACCOUNT });
      }
      if (req.url === '/clear') {
        inbox.length = 0;
        return reply(200, { emails: 0 });
      }
      if (req.url === '/add') {
        const { file, filename, from = 'Harbour Accounts <accounts@harbour.example>', subject = 'Invoice attached' } = JSON.parse(body || '{}');
        const data = fs.readFileSync(path.resolve(file));
        const id = `sim-${inbox.length + 1}-${Date.now()}`;
        inbox.unshift({ id, from, subject, filename: filename || path.basename(file), data, at: Date.now() });
        return reply(200, { id, emails: inbox.length });
      }
      return reply(404, { error: 'unknown' });
    } catch (err) {
      return reply(400, { error: err.message });
    }
  });
});
const CONTROL_PORT = Number(process.env.MAILBOX_CONTROL_PORT || 4010);
control.listen(CONTROL_PORT, '127.0.0.1', () => console.log(`Simulated mailbox control on http://127.0.0.1:${CONTROL_PORT}`));
