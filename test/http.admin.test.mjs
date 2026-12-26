import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startFakeTrendyol, fakeTrendyolEnv } from './helpers/fake-trendyol.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-admin-'));
process.env.ASTROPRESS_CONTENT = path.join(tmp, 'content');
process.env.ASTROPRESS_STATE = path.join(tmp, 'state');
// Hermetik: "Host allowlist dışı istek 403" ambient ASTROPRESS_ALLOW_ANY_HOST=1'e (ör. compose dev
// env'i) bağlı olmasın — createAdminServer bu değişkeni oluşturma anında okur.
const prevAllowAnyHost = process.env.ASTROPRESS_ALLOW_ANY_HOST;
delete process.env.ASTROPRESS_ALLOW_ANY_HOST;

const store = await import('../mcp/store.mjs');
const { createAdminServer, createPreviewServer } = await import('../mcp/http.mjs');

const TOKEN = 'test-admin-token-0123456789';
const authHeader = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Host başlığını serbestçe seçebilmek için ham http istemcisi (fetch Host'i bırakmaz).
function rawRequest(port, requestPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: requestPath, headers, method }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    r.on('error', reject);
    if (method !== 'GET') r.write(headers.__body ?? '');
    r.end();
  });
}

const admin = createAdminServer({ token: TOKEN });
const distRoot = path.join(tmp, 'dist');
const preview = createPreviewServer({ distRoot });
const adminPort = await listen(admin);
const previewPort = await listen(preview);
const base = `http://127.0.0.1:${adminPort}`;

test.after(() => {
  admin.close();
  admin.closeAllConnections?.();
  preview.close();
  preview.closeAllConnections?.();
  if (prevAllowAnyHost === undefined) delete process.env.ASTROPRESS_ALLOW_ANY_HOST;
  else process.env.ASTROPRESS_ALLOW_ANY_HOST = prevAllowAnyHost;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temizlik best-effort */ }
});

test('createAdminServer: token yoksa fail-fast', () => {
  assert.throws(() => createAdminServer({ token: '' }), /ASTROPRESS_ADMIN_TOKEN/);
  assert.throws(() => createAdminServer({ token: 'kısa' }), /ASTROPRESS_ADMIN_TOKEN/);
});

test('Yetkisiz /api/* isteği 401 döner', async () => {
  const r = await fetch(`${base}/api/content`);
  assert.equal(r.status, 401);
});

test('Yanlış Bearer token 401 döner', async () => {
  const r = await fetch(`${base}/api/content`, { headers: { Authorization: 'Bearer yanlis-token-degeri' } });
  assert.equal(r.status, 401);
});

test('Doğru Bearer token ile /api/content 200 + güvenlik başlıkları', async () => {
  const r = await fetch(`${base}/api/content`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
});

test('Login akışı: yanlış token 401, doğru token çerez verir ve çerez yetkilendirir', async () => {
  const bad = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'yanlis-token-degeri' }),
  });
  assert.equal(bad.status, 401);

  const ok = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  });
  assert.equal(ok.status, 200);
  const setCookie = ok.headers.get('set-cookie') || '';
  assert.match(setCookie, /ap_admin=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const sid = /ap_admin=([^;]+)/.exec(setCookie)[1];

  const withCookie = await fetch(`${base}/api/content`, { headers: { Cookie: `ap_admin=${sid}` } });
  assert.equal(withCookie.status, 200);
});

test('Host allowlist dışı istek 403 döner (DNS rebinding)', async () => {
  const r = await rawRequest(adminPort, '/api/content', { Host: 'evil.example.com' });
  assert.equal(r.status, 403);
});

test('Cross-Origin mutasyon 403 döner (CSRF)', async () => {
  const r = await fetch(`${base}/api/content`, {
    method: 'POST',
    headers: { ...authHeader, Origin: 'http://evil.example.com' },
    body: JSON.stringify({ title: 'x', collection: 'blog' }),
  });
  assert.equal(r.status, 403);
});

test('application/json dışı mutasyon 415 döner', async () => {
  const r = await fetch(`${base}/api/content`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ title: 'x', collection: 'blog' }),
  });
  assert.equal(r.status, 415);
});

test('collection allowlist: ../../ isteği 400 ile reddedilir', async () => {
  const r = await fetch(`${base}/api/content?collection=../../`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error, /Bilinmeyen collection/);
});

test('JS frontmatter motoru çalışmaz — kod çalıştırmak yerine hata fırlatır', async () => {
  const blogDir = path.join(process.env.ASTROPRESS_CONTENT, 'blog');
  fs.mkdirSync(blogDir, { recursive: true });
  fs.writeFileSync(path.join(blogDir, 'js-frontmatter.md'), '---js\nconst pwned = "executed";\n---\nGövde');
  assert.throws(() => store.listContent('blog'), /JS frontmatter motoru devre dışı/);
  assert.throws(() => store.readContent('blog', 'js-frontmatter'), /JS frontmatter motoru devre dışı/);
});

test('1MB üstü gövde 413 döner', async () => {
  const big = { title: 'x', collection: 'blog', body: 'A'.repeat(1.5 * 1024 * 1024) };
  const r = await fetch(`${base}/api/content`, {
    method: 'POST',
    headers: authHeader,
    body: JSON.stringify(big),
  });
  assert.equal(r.status, 413);
});

test('Admin UI kimlikle sunulur ve kısıtlayıcı CSP taşır', async () => {
  const r = await fetch(`${base}/admin`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /text\/html/);
  const csp = r.headers.get('content-security-policy') || '';
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
});

test('Bilinmeyen API rotası kimlikle 404 döner', async () => {
  const r = await fetch(`${base}/api/yok`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 404);
});

test('Preview: / ve /site/ dist kökünü servis eder, CSP taşır', async () => {
  fs.mkdirSync(distRoot, { recursive: true });
  fs.writeFileSync(path.join(distRoot, 'index.html'), '<p>preview-ok</p>');
  const root = await fetch(`http://127.0.0.1:${previewPort}/`);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /preview-ok/);
  const prefixed = await rawRequest(previewPort, '/site/', { Host: `127.0.0.1:${previewPort}` });
  assert.equal(prefixed.status, 200);
  const csp = root.headers.get('content-security-policy') || '';
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(root.headers.get('x-content-type-options'), 'nosniff');
});

test('Preview: dist dışına kaçış denemeleri içerik sızdırmaz, olmayan yol 404', async () => {
  const outside = path.join(tmp, 'distsiz');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'index.html'), '<p>secret</p>');

  // WHATWG URL ham ../ ve %2e%2e'yi normalize eder (güvenli); Windows'ta gerçek vektör %5C'dir.
  const dotdot = await rawRequest(previewPort, '/../distsiz/', { Host: `127.0.0.1:${previewPort}` });
  assert.ok(dotdot.status === 404 || dotdot.status === 403, '../ isteği 200 dönmemeli');

  if (process.platform === 'win32') {
    const backslash = await rawRequest(previewPort, '/..%5Cdistsiz/', { Host: `127.0.0.1:${previewPort}` });
    assert.equal(backslash.status, 403);
  }

  const missing = await fetch(`http://127.0.0.1:${previewPort}/yok-boyle-sayfa/`);
  assert.equal(missing.status, 404);
});

test('Preview: symlink/junction ile dist kökünden kaçış 403', async () => {
  const outside = path.join(tmp, 'kaçış-hedefi');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'index.html'), '<p>secret</p>');
  const linkPath = path.join(distRoot, 'link');
  let linkOk = false;
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linkOk = true;
  } catch { /* yetkisiz ortamda symlink kurulamayabilir — test atlanır */ }
  if (!linkOk) return;

  const r = await fetch(`http://127.0.0.1:${previewPort}/link/`);
  assert.equal(r.status, 403);
  fs.rmSync(linkPath, { force: true });
});

// --- Pazaryeri senkronu (yol haritası 8a): admin API yüzeyi ---

const TRENDYOL_KEYS = ['TRENDYOL_SELLER_ID', 'TRENDYOL_API_KEY', 'TRENDYOL_API_SECRET', 'TRENDYOL_BASE_URL', 'TRENDYOL_USER_AGENT'];
// Geliştirici makinesinde gerçek kimlik bilgisi tanımlı olsa bile testler belirleyici kalsın.
function withoutTrendyolEnv() {
  const saved = {};
  for (const k of TRENDYOL_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  return () => {
    for (const k of TRENDYOL_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}
const postSync = (body) => fetch(`${base}/api/marketplace/sync`, { method: 'POST', headers: authHeader, body: JSON.stringify(body) });

test('POST /api/marketplace/sync: yapılandırılmamışsa 400 + açıklayıcı hata (401 değil — oturum akışı bozulmaz)', async () => {
  const restore = withoutTrendyolEnv();
  try {
    const r = await postSync({ marketplace: 'trendyol', dryRun: true });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /TRENDYOL_SELLER_ID, TRENDYOL_API_KEY ve TRENDYOL_API_SECRET/);
  } finally { restore(); }
});

test('POST /api/marketplace/sync: dryRun boolean değilse / slugs string dizisi değilse 400', async () => {
  // "true" metni gerçek senkron başlatmamalı: tür doğrulaması ops'a girmeden reddeder.
  assert.equal((await postSync({ marketplace: 'trendyol', dryRun: 'true' })).status, 400);
  assert.equal((await postSync({ marketplace: 'trendyol', slugs: 'urun' })).status, 400);
  assert.equal((await postSync({ marketplace: 'trendyol', slugs: [1] })).status, 400);
});

test('POST /api/marketplace/sync + /api/tasks/:id/approve: plan → senkron (stok itilir) → fiyat görevi onayla (push)', async () => {
  const restore = withoutTrendyolEnv();
  const fake = await startFakeTrendyol();
  Object.assign(process.env, fakeTrendyolEnv(fake));
  try {
    store.writeContent('products', 'api-urun', {
      title: 'API Ürünü', type: 'product', status: 'published', author: 'İnsan', excerpt: '', date: '2026-12-11',
      seoTitle: '', seoDesc: '', lang: 'tr', translationOf: '', price: 460, stock: 12, barcode: '2001',
    }, 'Gövde\n');
    fake.listings.set('2001', { salePrice: 440, listPrice: 500, quantity: 10 });

    const plan = await (await postSync({ marketplace: 'trendyol', dryRun: true })).json();
    assert.equal(plan.dryRun, true);
    assert.deepEqual(plan.stock, [{ slug: 'api-urun', barcode: '2001', from: 10, to: 12 }]);
    assert.deepEqual(plan.price, [{ slug: 'api-urun', barcode: '2001', from: 440, to: 460 }]);
    assert.equal(fake.seen.filter((s) => s.method === 'POST').length, 0, 'plan yazma yapmaz');

    const sync = await (await postSync({ marketplace: 'trendyol' })).json();
    const taskId = sync.priceTask.taskId;
    const approved = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/approve`, { method: 'POST', headers: authHeader })).json();
    assert.equal(approved.pushed.ok, 1);
    assert.equal(approved.pushed.marketplace, 'trendyol');
    // Sıra ve içerik: önce stok (senkron), sonra fiyat (insan onayı) — fiyat senkron çağrısından gitmedi.
    assert.deepEqual(fake.seen.filter((s) => s.method === 'POST').map((s) => s.body.items), [
      [{ barcode: '2001', quantity: 12 }],
      [{ barcode: '2001', salePrice: 460 }],
    ]);
    const tasks = await (await fetch(`${base}/api/tasks`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(tasks.find((t) => t.id === taskId).status, 'done');
  } finally {
    await fake.close();
    restore();
  }
});

test('pazaryeri hatası admin API\u2019de 502 döner (401/429 değil) ve kimlik bilgisi içermiyor', async () => {
  const restore = withoutTrendyolEnv();
  Object.assign(process.env, { TRENDYOL_SELLER_ID: '123456', TRENDYOL_API_KEY: 'gizli-anahtar', TRENDYOL_API_SECRET: 'gizli-sir', TRENDYOL_BASE_URL: 'http://127.0.0.1:9/integration' });
  try {
    const r = await postSync({ marketplace: 'trendyol', dryRun: true });
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.match(j.error, /Trendyol servisine ulaşılamadı/);
    assert.doesNotMatch(j.error, /gizli-anahtar|gizli-sir/);
  } finally { restore(); }
});