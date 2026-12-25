import 'reflect-metadata';
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app-config';
import { BUILD_RUNNER } from '../../src/builds/application/ports';
import { FakeBuildRunner } from '../builds/fake-build-runner';

const DEFAULT_AGENTS = {
  operator: { name: 'İnsan Operatör', perms: { create: true, edit: true, delete: true, commerce: true, publish: true } },
  'content-studio': { name: 'İçerik Stüdyosu', perms: { create: true, edit: true, delete: true, commerce: false, publish: false } },
  'commerce-bot': { name: 'Commerce Bot', perms: { create: false, edit: true, delete: false, commerce: true, publish: false } },
  'seo-agent': { name: 'SEO Agent', perms: { create: false, edit: true, delete: false, commerce: false, publish: false } },
  reader: { name: 'Salt Okunur', perms: { create: false, edit: false, delete: false, commerce: false, publish: false } },
};

const validSite = { id: 'kahve', name: 'Kahve', locales: ['tr', 'en'], defaultLocale: 'tr' };

const orig = {
  state: process.env.ASTROPRESS_STATE,
  sitesFile: process.env.ASTROPRESS_SITES_FILE,
  agents: process.env.ASTROPRESS_AGENTS_FILE,
  rateLimit: process.env.ASTROPRESS_RATE_LIMIT,
  readRateLimit: process.env.ASTROPRESS_READ_RATE_LIMIT,
  allowedHosts: process.env.ASTROPRESS_ALLOWED_HOSTS,
  allowAnyHost: process.env.ASTROPRESS_ALLOW_ANY_HOST,
  redisUrl: process.env.REDIS_URL,
  auth: process.env.ASTROPRESS_AUTH,
  nodeEnv: process.env.NODE_ENV,
  trustProxy: process.env.TRUST_PROXY,
};
let cleanup: (() => Promise<void>) | null = null;
// Hermetik: Host guard davranışı ambient ortama bağlı olmasın — compose dev env'i ASTROPRESS_ALLOW_ANY_HOST=1
// verir (allowlist'i genişleten ASTROPRESS_ALLOWED_HOSTS da sızabilir). Testler bu değişkenleri boot'tan
// ÖNCE kendisi ayarlar; her test sonunda temel durum (tanımsız) geri gelir, ambient değerler dosya sonunda.
after(() => {
  for (const [key, val] of [['ASTROPRESS_ALLOWED_HOSTS', orig.allowedHosts], ['ASTROPRESS_ALLOW_ANY_HOST', orig.allowAnyHost]] as const) {
    if (val === undefined) delete process.env[key]; else process.env[key] = val;
  }
});
delete process.env.ASTROPRESS_ALLOW_ANY_HOST;
delete process.env.ASTROPRESS_ALLOWED_HOSTS;
afterEach(async () => {
  if (cleanup) { await cleanup(); cleanup = null; }
  const restore: Record<string, string | undefined> = {
    ASTROPRESS_STATE: orig.state,
    ASTROPRESS_SITES_FILE: orig.sitesFile,
    ASTROPRESS_AGENTS_FILE: orig.agents,
    ASTROPRESS_RATE_LIMIT: orig.rateLimit,
    ASTROPRESS_READ_RATE_LIMIT: orig.readRateLimit,
    ASTROPRESS_ALLOWED_HOSTS: undefined,
    ASTROPRESS_ALLOW_ANY_HOST: undefined,
    REDIS_URL: orig.redisUrl,
    ASTROPRESS_AUTH: orig.auth,
    NODE_ENV: orig.nodeEnv,
    TRUST_PROXY: orig.trustProxy,
  };
  for (const [key, val] of Object.entries(restore)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

// main.ts üretim konfigürasyonu artık tek kaynak: configureApp (spec §8 güncel — helmet,
// ValidationPipe, trust proxy test altında; issue #10).
async function boot(opts: { agents?: Record<string, unknown>; rateLimit?: number; readLimit?: number; runner?: FakeBuildRunner; auth?: 'header' | 'token'; authRaw?: string; tokens?: Record<string, string> } = {}): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-perimeter-'));
  process.env.ASTROPRESS_STATE = dir;
  // Sites file adapter ASTROPRESS_SITES_FILE ile izole edilir (sites.http.spec.ts emsali);
  // yoksa POST committed kök sites.json'a yazar → config kirlenir + test idempotent olmaz.
  process.env.ASTROPRESS_SITES_FILE = path.join(dir, 'sites.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify(opts.agents ?? DEFAULT_AGENTS), 'utf8');
  process.env.ASTROPRESS_AGENTS_FILE = agentsFile;
  if (opts.authRaw !== undefined) process.env.ASTROPRESS_AUTH = opts.authRaw;
  else if (opts.auth) process.env.ASTROPRESS_AUTH = opts.auth;
  else delete process.env.ASTROPRESS_AUTH;
  if (opts.tokens) {
    const { hashToken } = await import('../../src/security/application/token-store');
    const map: Record<string, string> = {};
    for (const [agentId, plaintext] of Object.entries(opts.tokens)) map[agentId] = hashToken(plaintext);
    fs.writeFileSync(path.join(dir, 'agent-tokens.json'), JSON.stringify(map), 'utf8');
  }
  if (opts.rateLimit !== undefined) process.env.ASTROPRESS_RATE_LIMIT = String(opts.rateLimit);
  else delete process.env.ASTROPRESS_RATE_LIMIT;
  if (opts.readLimit !== undefined) process.env.ASTROPRESS_READ_RATE_LIMIT = String(opts.readLimit);
  else delete process.env.ASTROPRESS_READ_RATE_LIMIT;
  // Perimeter testleri guard davranışını doğrular (storage-agnostic): her boot taze in-memory
  // throttler ister. Ambient REDIS_URL Redis storage'ı boot'lar arası kalıcı yapar → state leak.
  // Redis STORAGE doğruluğu ayrı redis-throttler.spec.ts'de (flushdb izolasyonlu) test edilir.
  delete process.env.REDIS_URL;
  let app: NestExpressApplication | null = null;
  try {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(BUILD_RUNNER).useValue(opts.runner ?? new FakeBuildRunner())
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
    // Kasıtlı 413 (PayloadTooLargeError, HttpException değil) Nest ExceptionsHandler ERROR log'u basar → test çıktısı pristine kalsın.
    app.useLogger(false);
    configureApp(app);
    await app.listen(0);
  } catch (err) {
    // Boot reddedildi (fail-fast testleri): cleanup henüz kaydolmadı — app'yi kapat, Temp dizinini sil.
    await app?.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const started = app as NestExpressApplication;
  const port = (started.getHttpServer().address() as AddressInfo).port;
  cleanup = async () => { await started.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return `http://127.0.0.1:${port}`;
}

async function send(url: string, method: string, body?: unknown, agent?: string, bearer?: string): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (agent) headers['X-Astropress-Agent'] = agent;
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
  return fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

// Host header'ı kesin kontrol için raw socket (undici Host override belirsiz; mcp/smoke-http.mjs emsali).
function rawStatus(url: string, host: string, agent?: string): Promise<number> {
  const port = Number(new URL(url).port);
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const lines = ['GET /sites HTTP/1.1', `Host: ${host}`, 'Connection: close'];
      if (agent) lines.push(`X-Astropress-Agent: ${agent}`);
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('raw socket timeout')); }, 5000);
    sock.on('data', (d) => {
      buf += d.toString();
      if (buf.includes('\r\n\r\n')) { clearTimeout(timer); sock.destroy(); resolve(Number(buf.split(' ')[1])); }
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

// --- HOST ---
test('host: evil Host header → 403', async () => {
  const url = await boot();
  assert.equal(await rawStatus(url, 'evil.com'), 403);
});

test('host: localhost Host header → 200', async () => {
  const url = await boot();
  assert.equal(await rawStatus(url, 'localhost'), 200);
});

test('host: 127.0.0.1 Host header → 200', async () => {
  const url = await boot();
  assert.equal(await rawStatus(url, '127.0.0.1'), 200);
});

test('host: ASTROPRESS_ALLOW_ANY_HOST=1 → evil Host passes', async () => {
  const url = await boot();
  process.env.ASTROPRESS_ALLOW_ANY_HOST = '1';
  assert.equal(await rawStatus(url, 'evil.com'), 200);
});

// --- IDENTITY ---
test('identity: no header → default content-studio (POST sites → 201)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'POST', validSite);
  assert.equal(res.status, 201);
});

test('identity: unknown agent header → 401', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'GET', undefined, 'hacker');
  assert.equal(res.status, 401);
});

// --- BODY ---
test('body: >1MB POST → 413', async () => {
  const url = await boot();
  const big = { id: 'x', name: 'a'.repeat(2 * 1024 * 1024), locales: ['tr'], defaultLocale: 'tr' };
  const res = await send(`${url}/sites`, 'POST', big);
  assert.equal(res.status, 413);
});

// --- RBAC ---
test('rbac: reader GET sites → 200 (public read)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'GET', undefined, 'reader');
  assert.equal(res.status, 200);
});

test('rbac: reader POST sites → 403 (create denied)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'POST', validSite, 'reader');
  assert.equal(res.status, 403);
});

test('rbac: content-studio POST sites → 201 (create allowed)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'POST', validSite, 'content-studio');
  assert.equal(res.status, 201);
});

test('rbac: commerce-bot POST sites → 403 (create:false)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'POST', validSite, 'commerce-bot');
  assert.equal(res.status, 403);
});

test('rbac: seo-agent PUT locales → 200 (edit allowed)', async () => {
  const url = await boot();
  await send(`${url}/sites`, 'POST', validSite, 'content-studio');
  const res = await send(`${url}/sites/kahve/locales`, 'PUT', { locales: ['tr', 'en'], defaultLocale: 'tr' }, 'seo-agent');
  assert.equal(res.status, 200);
});

test('rbac: reader PUT locales → 403 (edit denied)', async () => {
  const url = await boot();
  await send(`${url}/sites`, 'POST', validSite, 'content-studio');
  const res = await send(`${url}/sites/kahve/locales`, 'PUT', { locales: ['tr', 'en'], defaultLocale: 'tr' }, 'reader');
  assert.equal(res.status, 403);
});

test('rbac: content-studio POST builds → 202 (edit allowed)', async () => {
  const url = await boot();
  const res = await send(`${url}/builds`, 'POST', {}, 'content-studio');
  assert.equal(res.status, 202); // issue #13 takip: POST /builds 202 Accepted
});

test('rbac: reader POST builds → 403 (edit denied, resource gap closed)', async () => {
  const url = await boot();
  const res = await send(`${url}/builds`, 'POST', {}, 'reader');
  assert.equal(res.status, 403);
});

// --- RATE-LIMIT ---
test('rate-limit: mutation over low limit → 429', async () => {
  const url = await boot({ rateLimit: 2 });
  assert.equal((await send(`${url}/builds`, 'POST', {}, 'content-studio')).status, 202); // issue #13 takip: 202 Accepted
  assert.equal((await send(`${url}/builds`, 'POST', {}, 'content-studio')).status, 202);
  assert.equal((await send(`${url}/builds`, 'POST', {}, 'content-studio')).status, 429);
});

test('rate-limit: GET mutasyon limitine sayılmaz (rateLimit=2 iken 5 GET → 429 yok)', async () => {
  const url = await boot({ rateLimit: 2 });
  for (let i = 0; i < 5; i++) {
    assert.equal((await send(`${url}/sites`, 'GET', undefined, 'content-studio')).status, 200);
  }
});

test('rate-limit: per-agent isolation (A throttled, B passes)', async () => {
  const url = await boot({ rateLimit: 2 });
  await send(`${url}/builds`, 'POST', {}, 'content-studio');
  await send(`${url}/builds`, 'POST', {}, 'content-studio');
  assert.equal((await send(`${url}/builds`, 'POST', {}, 'content-studio')).status, 429);
  assert.equal((await send(`${url}/builds`, 'POST', {}, 'commerce-bot')).status, 202); // issue #13 takip: 202 Accepted
});

// --- TOKEN MODE (Faz-2+) ---
const TOKENS = { 'content-studio': 'astro_cs_token', reader: 'astro_reader_token', 'commerce-bot': 'astro_cb_token' };

test('token mode: valid bearer content-studio POST sites → 201', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS });
  const res = await send(`${url}/sites`, 'POST', validSite, undefined, 'astro_cs_token');
  assert.equal(res.status, 201);
});

test('token mode: reader bearer POST sites → 403 (RBAC via resolved agent)', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS });
  const res = await send(`${url}/sites`, 'POST', validSite, undefined, 'astro_reader_token');
  assert.equal(res.status, 403);
});

test('token mode: missing bearer → 401 (fallback YOK)', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS });
  const res = await send(`${url}/sites`, 'GET');
  assert.equal(res.status, 401);
});

test('token mode: invalid bearer → 401', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS });
  const res = await send(`${url}/sites`, 'GET', undefined, undefined, 'astro_wrong');
  assert.equal(res.status, 401);
});

test('token mode: X-Astropress-Agent ignored (header var, bearer yok → 401)', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS });
  const res = await send(`${url}/sites`, 'GET', undefined, 'content-studio');
  assert.equal(res.status, 401);
});

test('token mode: GET requires bearer (valid → 200)', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS });
  const res = await send(`${url}/sites`, 'GET', undefined, undefined, 'astro_reader_token');
  assert.equal(res.status, 200);
});

test('token mode: per-agent rate-limit (bearer)', async () => {
  const url = await boot({ auth: 'token', tokens: TOKENS, rateLimit: 2 });
  assert.equal((await send(`${url}/builds`, 'POST', {}, undefined, 'astro_cs_token')).status, 202); // issue #13 takip: 202 Accepted
  assert.equal((await send(`${url}/builds`, 'POST', {}, undefined, 'astro_cs_token')).status, 202);
  assert.equal((await send(`${url}/builds`, 'POST', {}, undefined, 'astro_cs_token')).status, 429);
  assert.equal((await send(`${url}/builds`, 'POST', {}, undefined, 'astro_cb_token')).status, 202);
});

test('token mode: empty store → boot-safe, all 401', async () => {
  const url = await boot({ auth: 'token' });
  const res = await send(`${url}/sites`, 'GET', undefined, undefined, 'astro_any');
  assert.equal(res.status, 401);
});

// --- Issue #10: fail-fast, IPv6 host, allowed hosts, hardening başlıkları, domain 400, read limit ---

test('auth fail-fast: NODE_ENV=production + header modu reddedilir', async () => {
  process.env.NODE_ENV = 'production';
  process.env.ASTROPRESS_AUTH = 'header';
  await assert.rejects(() => boot(), /production/);
});

test('auth fail-fast: bilinmeyen ASTROPRESS_AUTH değeri reddedilir', async () => {
  await assert.rejects(() => boot({ authRaw: 'oauth' }), /Bilinmeyen ASTROPRESS_AUTH/);
});

test('rate-limit: negatif ASTROPRESS_RATE_LIMIT boot\u2019u öldürür (sessiz kilit yok)', async () => {
  await assert.rejects(() => boot({ rateLimit: -5 }), /pozitif tam sayı/);
});

test('host: [::1]evil.com IPv6 bypass → 403 (kabul kriteri)', async () => {
  const url = await boot();
  assert.equal(await rawStatus(url, '[::1]evil.com'), 403);
});

test('host: [::1]:port geçerli IPv6 → 200', async () => {
  const url = await boot();
  assert.equal(await rawStatus(url, `[::1]:${Number(new URL(url).port)}`), 200);
});

test('host: ASTROPRESS_ALLOWED_HOSTS ile ek domain → 200', async () => {
  process.env.ASTROPRESS_ALLOWED_HOSTS = 'kahve.example.com,api.internal:8080';
  const url = await boot();
  assert.equal(await rawStatus(url, 'kahve.example.com'), 200);
  assert.equal(await rawStatus(url, 'api.internal:8080'), 200);
  assert.equal(await rawStatus(url, 'other.example.com'), 403);
});

test('hardening: x-powered-by yok, nosniff var (helmet + configureApp)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'GET');
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('domain: name:123 → 500 değil 400 (kabul kriteri)', async () => {
  const url = await boot();
  const res = await send(`${url}/sites`, 'POST', { id: 'kahve', name: 123, locales: ['tr'], defaultLocale: 'tr' });
  assert.equal(res.status, 400);
});

test('domain: body null → 500 değil 400 (kabul kriteri)', async () => {
  const url = await boot();
  const res = await fetch(`${url}/sites`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null' });
  assert.equal(res.status, 400);
});

test('rate-limit: GET ayrı okuma limiti (readLimit=3 → 4. GET 429)', async () => {
  const url = await boot({ readLimit: 3 });
  for (let i = 0; i < 3; i++) {
    assert.equal((await send(`${url}/sites`, 'GET', undefined, 'reader')).status, 200);
  }
  assert.equal((await send(`${url}/sites`, 'GET', undefined, 'reader')).status, 429);
});