import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startFakeTrendyol, fakeTrendyolEnv } from './helpers/fake-trendyol.mjs';

// Pazaryeri senkronu — guardrail'ler ve onay zinciri (yol haritası madde 8a).
// Gerçek pazaryerine çağrı YOK: ops → gerçek adaptör → yerel sahte sunucu (test/helpers/fake-trendyol.mjs).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-marketplace-'));
process.env.ASTROPRESS_CONTENT = path.join(tmp, 'content');
process.env.ASTROPRESS_STATE = path.join(tmp, 'state');
const fake = await startFakeTrendyol();
Object.assign(process.env, fakeTrendyolEnv(fake));

const store = await import('../mcp/store.mjs');
const ops = await import('../mcp/ops.mjs');
const { createMcpServer } = await import('../mcp/factory.mjs');
const { getAgent } = await import('../mcp/auth.mjs');

after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temizlik best-effort */ }
  return fake.close();
});

const FULL = { create: true, edit: true, delete: true, commerce: true, publish: true, build: true };
const COMMERCE = { create: false, edit: true, delete: false, commerce: true, publish: false, build: false }; // commerce-bot
const EDITOR = { create: true, edit: true, delete: true, commerce: false, publish: false, build: false }; // content-studio
const READER = { create: false, edit: false, delete: false, commerce: false, publish: false, build: false };

function product(slug, { price = 0, stock = 0, barcode, lang = 'tr', status = 'published' } = {}) {
  store.writeContent('products', slug, {
    title: slug, type: 'product', status, author: 'İnsan', excerpt: '', date: '2026-12-11',
    seoTitle: '', seoDesc: '', lang, translationOf: '', price, stock,
    ...(barcode ? { barcode } : {}),
  }, 'Gövde\n');
}

// Sabit senaryo: a = yalnız stok farkı, b = yalnız fiyat farkı, c = fark yok.
// a-en = çeviri ikizi (aynı barkod, farklı fiyat — YOKSAYILMALI), d = taslak, e = barkodsuz, f = pazaryerinde yok.
function seed() {
  fake.listings.clear();
  fake.seen.length = 0;
  fake.events.length = 0;
  fake.failBarcodes.clear();
  fake.failNextWrite = null;
  store.writeJSON('tasks.json', []);
  fs.rmSync(path.join(process.env.ASTROPRESS_CONTENT, 'products'), { recursive: true, force: true });
  product('urun-a', { price: 420, stock: 34, barcode: '1001' });
  product('urun-a-en', { price: 999, stock: 0, barcode: '1001', lang: 'en' });
  product('urun-b', { price: 460, stock: 5, barcode: '1002' });
  product('urun-c', { price: 100, stock: 1, barcode: '100 3' }); // boşluklu barkod → 1003
  product('urun-d', { price: 5, stock: 5, barcode: '1004', status: 'draft' });
  product('urun-e', { price: 50, stock: 9 });
  product('urun-f', { price: 70, stock: 2, barcode: '1006' });
  fake.listings.set('1001', { salePrice: 420, listPrice: 500, quantity: 30 });
  fake.listings.set('1002', { salePrice: 440, listPrice: 500, quantity: 5 });
  fake.listings.set('1003', { salePrice: 100, listPrice: 100, quantity: 1 });
}

const writes = () => fake.seen.filter((s) => s.method === 'POST');
const audits = (action) => ops.audit({ limit: 500 }).filter((e) => e.action === action);
const bySlug = (list, slug) => list.find((x) => x.slug === slug);
const sync = (args, actor = 'commerce-bot', perms = COMMERCE) => ops.marketplaceSync({ marketplace: 'trendyol', ...args }, actor, perms);

test('dryRun: yalnız kanonik kayıtlar için fark planı; yazma yok; audit marketplace_plan', async () => {
  seed();
  const r = await sync({ dryRun: true }, 'content-studio', EDITOR);
  assert.equal(r.marketplace, 'trendyol');
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.stock, [{ slug: 'urun-a', barcode: '1001', from: 30, to: 34 }]);
  assert.deepEqual(r.price, [{ slug: 'urun-b', barcode: '1002', from: 440, to: 460 }]);
  assert.deepEqual(r.unmapped, ['urun-e']);
  const reason = (slug) => bySlug(r.skipped, slug)?.reason;
  assert.match(reason('urun-d'), /yayınlı değil \(durum: draft\)/);
  assert.match(reason('urun-a-en'), /çeviri kaydı/);
  assert.match(reason('urun-f'), /onaylı liste kaydı bulunamadı/);
  assert.equal(r.skipped.length, 3, 'c fark yok → planlı listede değil; e unmapped');
  assert.equal(writes().length, 0, 'dryRun hiçbir yazma çağrısı yapmamalı');
  assert.match(audits('marketplace_plan').at(-1).detail, /trendyol stok=1 fiyat=1 atlanan=3/);
});

test('sync (commerce yetkili): stok doğrudan itilir; fiyat onay kuyruğuna düşer (doğrudan fiyat yazması yok)', async () => {
  seed();
  const r = await sync({});
  assert.equal(r.dryRun, false);
  assert.deepEqual(writes().map((w) => w.body), [{ items: [{ barcode: '1001', quantity: 34 }] }], 'yalnız stok kalemi push edilir');
  assert.equal(r.stockPush.status, 'COMPLETED');
  assert.equal(r.stockPush.ok, 1);
  assert.equal(r.stockPush.failed.length, 0);

  const t = ops.tasks({ status: 'approval' }).find((x) => x.id === r.priceTask.taskId);
  assert.equal(t.kind, 'marketplace_price');
  assert.equal(t.collection, 'marketplace');
  assert.equal(t.slug, 'trendyol');
  assert.equal(t.requestedBy, 'commerce-bot');
  assert.equal(t.title, 'Trendyol fiyat güncellemesi — 1 ürün');
  assert.deepEqual(t.payload, { marketplace: 'trendyol', items: [{ slug: 'urun-b', barcode: '1002', from: 440, to: 460 }] });
  assert.deepEqual(t.contentHashes, { 'urun-b': store.contentHash('products', 'urun-b') });
  assert.match(audits('marketplace_stock').at(-1).detail, /^trendyol COMPLETED ok=1 basarisiz=0 batch=batch-/);
  assert.match(audits('request_marketplace_price').at(-1).detail, /trendyol 1 ürün/);
  assert.match(audits('marketplace_sync').at(-1).detail, /stok=1 fiyat=1/);
});

test('guardrail: commerce yetkisi yoksa stok farkı reddedilir + audit; yazma yok, görev açılmaz', async () => {
  seed();
  await assert.rejects(sync({}, 'content-studio', EDITOR), /Yetki yok: commerce/);
  assert.equal(writes().length, 0);
  assert.deepEqual(ops.tasks(), []);
  const denied = audits('denied').at(-1);
  assert.equal(denied.actor, 'content-studio');
  assert.match(denied.detail, /^commerce marketplace stok trendyol/);
});

test('guardrail: commerce\u2019siz kimlik stok farkı olmayan senkronu yapabilir — fiyat yine onay kuyruğuna gider', async () => {
  seed();
  const r = await sync({ slugs: ['urun-b'] }, 'content-studio', EDITOR);
  assert.equal(writes().length, 0);
  assert.equal(r.priceTask.status, 'approval');
  assert.equal(ops.tasks()[0].requestedBy, 'content-studio');
});

test('guardrail: edit yetkisi yoksa hiç ağ çağrısı yapılmadan reddedilir', async () => {
  seed();
  await assert.rejects(sync({ dryRun: true }, 'reader', READER), /Yetki yok: edit/);
  await assert.rejects(ops.marketplaceCheck({ marketplace: 'trendyol' }, 'reader', READER), /Yetki yok: edit/);
  assert.equal(fake.seen.length, 0);
});

test('approve (insan): görevdeki onaylı fiyatlar birebir push edilir — yalnız salePrice (stok/listPrice dokunulmaz)', async () => {
  seed();
  const { priceTask } = await sync({});
  fake.seen.length = 0;
  const r = await ops.approve({ taskId: priceTask.taskId }, 'human', FULL);
  assert.equal(r.taskId, priceTask.taskId);
  assert.equal(r.pushed.marketplace, 'trendyol');
  assert.equal(r.pushed.ok, 1);
  assert.equal(r.pushed.status, 'COMPLETED');
  assert.deepEqual(writes().map((w) => w.body), [{ items: [{ barcode: '1002', salePrice: 460 }] }]);
  const t = ops.tasks().find((x) => x.id === priceTask.taskId);
  assert.equal(t.status, 'done');
  assert.equal(t.result.ok, 1);
  assert.match(audits('approve_task').at(-1).detail, /^marketplace\/trendyol COMPLETED ok=1 basarisiz=0/);
});

test('guardrail: publish yetkisi olmayan (commerce-bot) fiyat görevini onaylayamaz — push yok, görev onayda', async () => {
  seed();
  const { priceTask } = await sync({});
  const before = writes().length;
  await assert.rejects(ops.approve({ taskId: priceTask.taskId }, 'commerce-bot', COMMERCE), /Yetki yok: publish/);
  assert.equal(writes().length, before);
  assert.equal(ops.tasks().find((x) => x.id === priceTask.taskId).status, 'approval');
});

test('guardrail (TOCTOU): istekten sonra ürün değişmişse onay reddedilir — push yok, audit hash-uyumsuz', async () => {
  seed();
  const { priceTask } = await sync({});
  const before = writes().length;
  const { data, body } = store.readContent('products', 'urun-b');
  store.writeContent('products', 'urun-b', { ...data, price: 470 }, body);
  await assert.rejects(ops.approve({ taskId: priceTask.taskId }, 'human', FULL), /değişti/);
  assert.equal(writes().length, before);
  assert.equal(ops.tasks().find((x) => x.id === priceTask.taskId).status, 'approval');
  assert.match(audits('approve_task').at(-1).detail, /hash-uyumsuz/);
});

test('reject: fiyat görevi reddedilir, pazaryerine hiçbir şey gitmez', async () => {
  seed();
  const { priceTask } = await sync({});
  const before = writes().length;
  const r = ops.reject({ taskId: priceTask.taskId }, 'human', FULL);
  assert.deepEqual(r, { taskId: priceTask.taskId, status: 'rejected', marketplace: 'trendyol' });
  assert.equal(writes().length, before);
  await assert.rejects(ops.approve({ taskId: priceTask.taskId }, 'human', FULL), /onay beklemiyor/);
});

test('push başarısız olursa görev onayda kalır ve tekrar denenebilir (audit fail)', async () => {
  seed();
  const { priceTask } = await sync({});
  fake.failNextWrite = { status: 401, body: {} };
  await assert.rejects(ops.approve({ taskId: priceTask.taskId }, 'human', FULL), (e) => e.code === 'auth');
  assert.equal(ops.tasks().find((x) => x.id === priceTask.taskId).status, 'approval');
  assert.match(audits('approve_task').at(-1).detail, /^marketplace\/trendyol fail auth$/);
  const r = await ops.approve({ taskId: priceTask.taskId }, 'human', FULL);
  assert.equal(r.pushed.ok, 1);
  assert.equal(ops.tasks().find((x) => x.id === priceTask.taskId).status, 'done');
});

test('batch\u2019te başarısız kalemler raporlanır (nedenlerle), görev tamamlanmış sayılır', async () => {
  seed();
  const { priceTask } = await sync({});
  fake.failBarcodes.set('1002', ['Ürün bulunamadı.']);
  const r = await ops.approve({ taskId: priceTask.taskId }, 'human', FULL);
  assert.equal(r.pushed.ok, 0);
  assert.deepEqual(r.pushed.failed, [{ barcode: '1002', reasons: ['Ürün bulunamadı.'] }]);
  assert.match(audits('approve_task').at(-1).detail, /ok=0 basarisiz=1/);
});

test('bekleyen fiyat onayı varken aynı pazaryeri için mükerrer görev açılmaz', async () => {
  seed();
  const r1 = await sync({});
  const r2 = await sync({});
  assert.equal(r2.priceTask.taskId, r1.priceTask.taskId);
  assert.match(r2.priceTask.note, /bekleyen fiyat onayı zaten var/);
  assert.equal(ops.tasks().length, 1);
});

test('fark yoksa not döner; yazma ve görev yok', async () => {
  seed();
  const r = await sync({ slugs: ['urun-c'] });
  assert.equal(r.note, 'Pazaryeri güncel — fark yok.');
  assert.deepEqual([r.stock, r.price, r.skipped], [[], [], []]);
  assert.equal(writes().length, 0);
  assert.deepEqual(ops.tasks(), []);
});

test('eşlenmiş ürün hiç yoksa "güncel" demez; pazaryerisine hiç istek gitmez', async () => {
  seed();
  // Eşlenmiş yayınlı kayıtları kaldır: geriye taslak (d) ve barkodsuz (e) kalır.
  for (const s of ['urun-a', 'urun-a-en', 'urun-b', 'urun-c', 'urun-f']) fs.rmSync(path.join(process.env.ASTROPRESS_CONTENT, 'products', `${s}.md`));
  for (const args of [{}, { dryRun: true }]) {
    const r = await sync(args, 'content-studio', EDITOR);
    assert.match(r.note, /Senkronlanacak eşlenmiş ürün yok/);
    assert.deepEqual(r.unmapped, ['urun-e']);
    assert.deepEqual(r.skipped.map((x) => x.slug), ['urun-d']);
  }
  assert.equal(fake.seen.length, 0);
  assert.deepEqual(ops.tasks(), []);
});

test('slugs filtresi: yalnız istenen ürünler; her istek picked ya da skipped olarak hesap verilir', async () => {
  seed();
  const r = await sync({ dryRun: true, slugs: ['urun-a', 'urun-d', 'urun-e', 'urun-a-en', 'yok-boyle-urun'] });
  assert.equal(r.stock.length, 1);
  assert.deepEqual(r.skipped.map((s) => s.slug).sort(), ['urun-a-en', 'urun-d', 'urun-e', 'yok-boyle-urun']);
  assert.match(bySlug(r.skipped, 'urun-e').reason, /barkod eşlemesi yok/);
  assert.match(bySlug(r.skipped, 'yok-boyle-urun').reason, /ürün bulunamadı/);
  assert.deepEqual(r.unmapped, []);
  const read = fake.seen.find((s) => s.query);
  assert.equal(read.query.barcodes, '1001', 'pazaryerinden yalnız seçilen ürünlerin barkodu sorulur');
});

test('yapılandırılmamışsa açıklayıcı hata; ağ çağrısı yok; görev push\u2019a kalksa da onayda kalır', async () => {
  seed();
  const saved = { ...process.env };
  const { priceTask } = await sync({});
  for (const k of Object.keys(fakeTrendyolEnv(fake))) delete process.env[k];
  try {
    const seen = fake.seen.length;
    await assert.rejects(sync({ slugs: ['urun-a'] }), /yapılandırılmamış/);
    await assert.rejects(ops.marketplaceCheck({ marketplace: 'trendyol' }, 'human', FULL), /yapılandırılmamış/);
    await assert.rejects(ops.approve({ taskId: priceTask.taskId }, 'human', FULL), /yapılandırılmamış/);
    assert.equal(fake.seen.length, seen);
    assert.equal(ops.tasks().find((x) => x.id === priceTask.taskId).status, 'approval');
    assert.match(audits('approve_task').at(-1).detail, /fail not_configured/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('marketplace_check: salt okunur; sonuç ve audit kimlik bilgisi içermiyor', async () => {
  seed();
  const r = await ops.marketplaceCheck({ marketplace: 'trendyol' }, 'human', FULL);
  assert.deepEqual(Object.keys(r).sort(), ['latencyMs', 'marketplace', 'ok']);
  assert.equal(r.ok, true);
  assert.equal(writes().length, 0);
  assert.equal(fake.seen.at(-1).query.size, '1');
  const text = JSON.stringify(r) + JSON.stringify(audits('marketplace_check'));
  assert.doesNotMatch(text, /test-key|test-secret/);
});

test('eşzamanlı senkronlar art arda işler (kilit): okuma/yazma iç içe geçmez, mükerrer görev yok', async () => {
  seed();
  const [r1, r2] = await Promise.all([sync({}), sync({})]);
  assert.deepEqual(fake.events, ['read', 'write', 'read', 'write']);
  assert.equal(r1.priceTask.taskId, r2.priceTask.taskId, 'ikinci senkron kilitten sonra görevi görüp mükerrer açmadı');
  assert.equal(ops.tasks().length, 1);
});

test('başarısız senkron kilidi bırakır: sonraki senkron çalışır; hata audit\u2019e kod ile yazılır', async () => {
  seed();
  fake.failNextWrite = { status: 500, body: {} };
  await assert.rejects(sync({ slugs: ['urun-a'] }), (e) => e.code === 'unavailable');
  assert.match(audits('marketplace_stock').at(-1).detail, /^trendyol fail unavailable$/);
  const r = await sync({ slugs: ['urun-a'] });
  assert.equal(r.stockPush.ok, 1);
});

test('MCP tool\u2019ları (gerçek factory): marketplace_sync dryRun çalışır; şema dışı pazaryeri ve yetkisiz kimlik hata döner', async () => {
  seed();
  const connect = async (agentId) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(getAgent(agentId));
    await server.connect(serverSide);
    const client = new Client({ name: 'astropress-test', version: '0.0.0' });
    await client.connect(clientSide);
    return { client, server };
  };
  const call = async (client, name, args) => client.callTool({ name, arguments: args });

  const bot = await connect('commerce-bot');
  try {
    const { tools } = await bot.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).filter((n) => n.startsWith('marketplace_')).sort(), ['marketplace_check', 'marketplace_sync']);
    const plan = await call(bot.client, 'marketplace_sync', { marketplace: 'trendyol', dryRun: true });
    assert.equal(plan.isError, undefined);
    assert.equal(JSON.parse(plan.content[0].text).stock.length, 1);
    assert.equal((await call(bot.client, 'marketplace_sync', { marketplace: 'n11' })).isError, true, 'şema dışı pazaryeri doğrulamadan geçmez');
    assert.equal((await call(bot.client, 'marketplace_check', { marketplace: 'trendyol' })).isError, undefined);
  } finally {
    await bot.client.close();
    await bot.server.close();
  }

  const reader = await connect('reader');
  try {
    const denied = await call(reader.client, 'marketplace_sync', { marketplace: 'trendyol', dryRun: true });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /Yetki yok: edit/);
  } finally {
    await reader.client.close();
    await reader.server.close();
  }
});
