import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startFakeTrendyol } from './helpers/fake-trendyol.mjs';

const { createTrendyolClient, TRENDYOL_BASE_URL } = await import('../mcp/marketplaces/trendyol.mjs');
const { getMarketplace, MARKETPLACES } = await import('../mcp/marketplaces/index.mjs');

// Trendyol adaptörü + yapılandırma sözleşmesi (yol haritası madde 8a). Gerçek pazaryerisine
// çağrı YOK: adaptör yerel sahte sunucuya (test/helpers/fake-trendyol.mjs) konuşur.
const fake = await startFakeTrendyol();
after(() => fake.close());

const creds = { sellerId: '123456', apiKey: 'test-key', apiSecret: 'test-secret' };
const client = (extra = {}) => createTrendyolClient({ ...creds, baseUrl: fake.baseUrl, ...extra });
const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const code = (e) => (e instanceof Error ? e.code : String(e));

test('istek başlıkları: Basic (kullanıcı adı API Key, parola API Secret) + User-Agent <sellerId> - SelfIntegration', async () => {
  const r = await client().ping();
  assert.deepEqual(r, { ok: true });
  const h = fake.seen[0];
  assert.equal(h.method, 'GET');
  assert.equal(h.path, '/integration/product/sellers/123456/products/approved/inventory-and-price');
  assert.equal(h.authorization, basic('test-key', 'test-secret'));
  assert.equal(h.userAgent, '123456 - SelfIntegration');
  assert.equal(h.query.page, '0');
  assert.equal(h.query.size, '1');
});

test('yanlış kimlik bilgisi 401 → auth (sahte sunucu başka bir sır bekliyor)', async () => {
  await assert.rejects(createTrendyolClient({ ...creds, apiSecret: 'yanlis', baseUrl: fake.baseUrl }).ping(), (e) => code(e) === 'auth' && e.upstreamStatus === 401 && e.status === 502);
});

test('getListings: barkod → fiyat/stok eşlemesi; 50\u2019li parsalar; arşivlenmiş varyant yok sayılır', async () => {
  for (let i = 0; i < 120; i++) fake.listings.set(`869${String(i).padStart(10, '0')}`, { salePrice: 100.5, listPrice: 120, quantity: 7 });
  fake.listings.set('869ARCHIVED001', { salePrice: 1, listPrice: 2, quantity: 3, archived: true });
  const barcodes = [...fake.listings.keys()];
  fake.seen.length = 0; // önceki testlerin ping'i sayılmasın
  const r = await client().getListings(barcodes);
  assert.equal(r.size, 120, 'arşivlenmiş varyant ve olmayan barkod dönmemeli');
  assert.deepEqual(r.get('8690000000000'), { salePrice: 100.5, listPrice: 120, quantity: 7 });
  assert.equal(r.has('869ARCHIVED001'), false);
  const reads = fake.seen.filter((s) => s.query);
  assert.equal(reads.length, 3, '121 barkod → 50 + 50 + 21 = 3 istek');
  for (const s of reads) assert.ok(s.query.barcodes.split(',').length <= 50);
  assert.deepEqual(reads.map((s) => s.query.barcodes.split(',').length), [50, 50, 21]);
});

test('getListings: totalPages göre sayfalar (size üst sınırı küçültülünce de kayıp yok)', async () => {
  fake.listings.clear();
  for (let i = 0; i < 25; i++) fake.listings.set(`BC${i}`, { salePrice: i, listPrice: i, quantity: i });
  fake.maxPageSize = 10;
  const r = await client().getListings([...fake.listings.keys()]);
  fake.maxPageSize = Infinity;
  assert.equal(r.size, 25);
  const pages = fake.seen.filter((s) => s.query).slice(-3).map((s) => s.query.page);
  assert.deepEqual(pages, ['0', '1', '2']);
});

test('submit: gövde {items:[{barcode, quantity|salePrice}]} ve 1000\u2019lik parsalar → her parsada bir batchRequestId', async () => {
  const items = Array.from({ length: 1001 }, (_, i) => ({ barcode: `S${i}`, quantity: i }));
  const r = await client().submit(items);
  assert.deepEqual(r, { batchRequestIds: ['batch-1', 'batch-2'] });
  const posts = fake.seen.filter((s) => s.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].path, '/integration/inventory/sellers/123456/products/price-and-inventory');
  assert.equal(posts[0].body.items.length, 1000);
  assert.equal(posts[1].body.items.length, 1);
  assert.deepEqual(posts[0].body.items[0], { barcode: 'S0', quantity: 0 }, 'yalnız verilen alanlar gönderilir');
});

test('waitBatches: IN_PROGRESS → COMPLETED; başarısız kalem nedenleri normalize edilir (requestItem nesne ve metin)', async () => {
  fake.requestItemAsString = true;
  fake.failBarcodes.set('S5', ['listPrice salePrice\u2019dan küçük olamaz']);
  fake.inProgressPolls = 2;
  let sleeps = 0;
  const c = client({ sleep: async () => { sleeps += 1; } });
  const { batchRequestIds } = await c.submit([{ barcode: 'S4', salePrice: 10 }, { barcode: 'S5', salePrice: 11 }]);
  const r = await c.waitBatches(batchRequestIds, [{ barcode: 'S4' }, { barcode: 'S5' }]);
  fake.inProgressPolls = 0;
  fake.requestItemAsString = false;
  fake.failBarcodes.clear();
  assert.equal(r.completed, true);
  assert.equal(sleeps, 2);
  assert.equal(r.results[0].status, 'COMPLETED');
  assert.deepEqual(r.results[0].items, [
    { barcode: 'S4', ok: true, failureReasons: [] },
    { barcode: 'S5', ok: false, failureReasons: ['listPrice salePrice\u2019dan küçük olamaz'] },
  ]);
});

test('waitBatches: üst sınır dolunca completed=false, durum IN_PROGRESS (kilitlenme yok)', async () => {
  fake.inProgressPolls = 99;
  let sleeps = 0;
  const { batchRequestIds } = await client({ sleep: async () => { sleeps += 1; } }).submit([{ barcode: 'S9', quantity: 1 }]);
  const r = await client({ sleep: async () => { sleeps += 1; }, pollAttempts: 4 }).waitBatches(batchRequestIds);
  fake.inProgressPolls = 0;
  assert.equal(r.completed, false);
  assert.equal(sleeps, 4);
  assert.equal(r.results[0].status, 'IN_PROGRESS');
});

test('hata eşlemesi: 403 auth, 429 rate_limit (+retryAfter), 400 request (alan mesajları), 500 unavailable', async () => {
  const cases = [
    { status: 403, body: {}, code: 'auth' },
    { status: 429, body: { errors: [{ key: 'too.many.requests', message: 'Too many requests' }] }, code: 'rate_limit' },
    { status: 400, body: { errors: [{ key: 'price.invalid', message: 'Geçersiz fiyat' }, { key: 'stock.invalid', message: 'Geçersiz stok' }] }, code: 'request' },
    { status: 500, body: {}, code: 'unavailable' },
  ];
  for (const c of cases) {
    fake.failNextWrite = { status: c.status, body: c.body };
    await assert.rejects(client().submit([{ barcode: 'X', salePrice: 1 }]), (e) => {
      assert.equal(code(e), c.code);
      assert.equal(e.upstreamStatus, c.status);
      assert.equal(e.status, 502, 'admin API\u2019mizde pazaryeri hatası 502 (401/429 değil)');
      if (c.status === 400) assert.match(e.message, /Geçersiz fiyat; Geçersiz stok/);
      return true;
    });
  }
});

test('hata mesajında kimlik bilgisi sızmaz: pazaryeri yanıtı sırrı geri dese bile ayıklanır', async () => {
  fake.failNextWrite = { status: 400, body: { errors: [{ key: 'bad', message: 'reddedilen anahtar: test-key / test-secret' }] } };
  await assert.rejects(client().submit([{ barcode: 'X', salePrice: 1 }]), (e) => {
    assert.match(e.message, /\*\*\*/);
    assert.doesNotMatch(e.message, /test-key|test-secret/);
    return true;
  });
});

test('bağlantı reddi → unavailable (neden kodu ile)', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  await assert.rejects(createTrendyolClient({ ...creds, baseUrl: `http://127.0.0.1:${port}/integration` }).ping(), (e) => code(e) === 'unavailable' && /ECONNREFUSED/.test(e.message));
});

test('yanıt yoksa zaman aşımı → timeout', async () => {
  fake.hang = true;
  try {
    await assert.rejects(client({ timeoutMs: 200 }).ping(), (e) => code(e) === 'timeout');
  } finally { fake.hang = false; }
});

test('yönlendirme izlenmez: Authorization başka host’a taşınmaz → unavailable', async () => {
  fake.redirectReads = true;
  try {
    await assert.rejects(client().getListings(['X']), (e) => code(e) === 'unavailable');
  } finally { fake.redirectReads = false; }
});

// --- Yapılandırma (env) ---

test('getMarketplace: eksik env → not_configured (değişken adları söylenir), ağ çağrısı yok', () => {
  const before = fake.seen.length;
  assert.throws(() => getMarketplace('trendyol', { env: { TRENDYOL_SELLER_ID: '123456', TRENDYOL_API_KEY: 'k' } }), (e) => {
    assert.equal(code(e), 'not_configured');
    assert.equal(e.status, 400);
    assert.match(e.message, /TRENDYOL_SELLER_ID, TRENDYOL_API_KEY ve TRENDYOL_API_SECRET/);
    return true;
  });
  assert.throws(() => getMarketplace('trendyol', { env: { TRENDYOL_SELLER_ID: ' ', TRENDYOL_API_KEY: '', TRENDYOL_API_SECRET: undefined } }), /yapılandırılmamış/);
  assert.throws(() => getMarketplace('hepsiburada'), /Bilinmeyen pazaryeri/);
  assert.equal(fake.seen.length, before);
  assert.deepEqual(MARKETPLACES, ['trendyol']);
});

test('getMarketplace: geçersiz değerler reddedilir (satıcı ID rakam değil / sırda \u201c:\u201d / http dış-adres)', () => {
  const base = { TRENDYOL_SELLER_ID: '123456', TRENDYOL_API_KEY: 'k', TRENDYOL_API_SECRET: 's', TRENDYOL_BASE_URL: TRENDYOL_BASE_URL };
  assert.throws(() => getMarketplace('trendyol', { env: { ...base, TRENDYOL_SELLER_ID: '../x' } }), /yalnız rakamlardan oluşmalı/);
  assert.throws(() => getMarketplace('trendyol', { env: { ...base, TRENDYOL_API_SECRET: 'a:b' } }), /":" bulunamaz/);
  assert.throws(() => getMarketplace('trendyol', { env: { ...base, TRENDYOL_BASE_URL: 'http://evil.example.com/integration' } }), /https olmalı/);
  assert.throws(() => getMarketplace('trendyol', { env: { ...base, TRENDYOL_BASE_URL: 'dosya değil' } }), /geçerli bir URL/);
});

test('getMarketplace: üretim adresi https, yerel test için loopback http kabul edilir; sahte sunucuya gerçekten bağlanır', async () => {
  const prod = getMarketplace('trendyol', { env: { TRENDYOL_SELLER_ID: '123456', TRENDYOL_API_KEY: 'k', TRENDYOL_API_SECRET: 's' } });
  assert.equal(prod.name, 'Trendyol');
  const c = getMarketplace('trendyol', { env: { TRENDYOL_SELLER_ID: '123456', TRENDYOL_API_KEY: 'test-key', TRENDYOL_API_SECRET: 'test-secret', TRENDYOL_BASE_URL: `${fake.baseUrl}/`, TRENDYOL_USER_AGENT: '123456 - SelfIntegration' } });
  assert.deepEqual(await c.ping(), { ok: true });
  assert.equal(fake.seen.at(-1).authorization, basic('test-key', 'test-secret'));
});

test('ping/check yanıtı kimlik bilgisi içermez', async () => {
  const text = JSON.stringify(await client().ping()) + JSON.stringify(await client().getListings(['8690000000000']));
  assert.doesNotMatch(text, /test-key|test-secret/);
});
