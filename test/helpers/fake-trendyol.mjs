import http from 'node:http';

// Sahte Trendyol apigw — pazaryeri sözleşme testleri için (yol haritası madde 8a).
// Dokümandaki üç uç noktayı taklit eder: onaylı stok/fiyat okuma, fiyat/stok yazma (zaman
// uyumsuz batch) ve batch sonucu. Gelen istekler `state.seen`'e kaydedilir (testler method,
// path, başlık ve gövdeyi doğrular); hata senaryoları `state` alanlarıyla kurulur.
// Burada kimlik bilgisi taşımaz: test yalnız adaptörün DOĞRU başlığı ürettiğini doğrular.
export async function startFakeTrendyol({ sellerId = '123456', apiKey = 'test-key', apiSecret = 'test-secret' } = {}) {
  const state = {
    baseUrl: '',
    listings: new Map(), // barcode → { salePrice, listPrice, quantity, archived? }
    seen: [], // { method, path, authorization, userAgent, body }
    events: [], // 'read' | 'write' — sıralama (kilit) testleri için
    failNextWrite: null, // { status, body } — bir sonraki yazma isteğine uygulanır
    inProgressPolls: 0, // batch sonucu bu kadar yoklamada IN_PROGRESS döner
    failBarcodes: new Map(), // barcode → failureReasons[] (batch sonucunda FAILED)
    requestItemAsString: false, // batch sonucunda requestItem'i JSON metni olarak bas
    maxPageSize: Infinity, // daha küçük verilirse sayfalama zorlanır
    redirectReads: false, // okuma uç noktası 302 döndürür (kimlik bilgisi başka host'a taşınmamalı)
    hang: false, // hiçbir yanıt yazmaz — istemcide zaman aşımı
  };
  const authHeader = `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`;
  const batches = new Map();
  let batchSeq = 0;

  const server = http.createServer((req, res) => {
    if (state.hang) return; // socket açık kalır; test sonunda closeAllConnections kapatır
    const url = new URL(req.url, 'http://fake.local');
    const send = (code, obj, extra = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    };
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.headers.authorization !== authHeader) {
        return send(401, { errors: [{ key: 'auth.invalid', message: 'Authentication error', errorCode: 401 }] });
      }
      const m = url.pathname.match(/^\/integration\/(inventory|product)\/sellers\/(\d+)\/(.+)$/);
      if (!m || m[2] !== sellerId) return send(404, { errors: [{ key: 'not.found', message: 'Bulunamadı' }] });
      const route = m[3];
      const body = raw ? JSON.parse(raw) : undefined;

      if (req.method === 'POST' && route === 'products/price-and-inventory') {
        state.seen.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization, userAgent: req.headers['user-agent'], body });
        state.events.push('write');
        if (state.failNextWrite) {
          const f = state.failNextWrite;
          state.failNextWrite = null;
          return send(f.status, f.body);
        }
        if (!Array.isArray(body.items) || body.items.length > 1000) {
          return send(400, { errors: [{ key: 'items', message: 'en fazla 1000 ürün', errorCode: 4001 }] });
        }
        batchSeq += 1;
        const id = `batch-${batchSeq}`;
        batches.set(id, { polls: 0, items: body.items });
        return send(200, { batchRequestId: id });
      }

      if (req.method === 'GET' && route === 'products/approved/inventory-and-price') {
        state.seen.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization, userAgent: req.headers['user-agent'], query: Object.fromEntries(url.searchParams) });
        state.events.push('read');
        if (state.redirectReads) return send(302, {}, { Location: `${url.pathname}-elsewhere` });
        const barcodes = (url.searchParams.get('barcodes') ?? '').split(',').filter(Boolean);
        const size = Math.min(Number(url.searchParams.get('size')) || 100, state.maxPageSize);
        const page = Number(url.searchParams.get('page')) || 0;
        const all = (barcodes.length ? barcodes : [...state.listings.keys()]).filter((b) => state.listings.has(b));
        const slice = all.slice(page * size, page * size + size);
        return send(200, {
          page: page, size: size, totalElements: all.length, totalPages: Math.max(1, Math.ceil(all.length / size)),
          content: slice.map((barcode) => ({ contentId: 1, productMainId: 1, variants: [{ variantId: 1, barcode, ...state.listings.get(barcode) }] })),
        });
      }

      const batch = req.method === 'GET' && route.startsWith('products/batch-requests/') && batches.get(route.slice('products/batch-requests/'.length));
      if (!batch) return send(404, { errors: [{ key: 'batch.not.found', message: 'Batch bulunamadı' }] });
      batch.polls += 1;
      if (batch.polls <= state.inProgressPolls) return send(200, { status: 'IN_PROGRESS', items: [] });
      const item = (it) => (state.failBarcodes.has(it.barcode)
        ? { requestItem: it, status: 'FAILED', failureReasons: state.failBarcodes.get(it.barcode) }
        : { requestItem: it, status: 'SUCCESS', failureReasons: [] });
      const items = batch.items.map(item);
      if (state.requestItemAsString) {
        for (const it of items) it.requestItem = JSON.stringify(it.requestItem);
      }
      return send(200, { status: 'COMPLETED', failedItemCount: items.filter((i) => i.status === 'FAILED').length, items });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  state.port = port;
  state.baseUrl = `http://127.0.0.1:${port}/integration`;
  state.close = () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  return state;
}

// Test ortamı: adaptörün sahte sunucuya bağlanması için gereken env (değerler test sabitidir).
export const fakeTrendyolEnv = (fake) => ({
  TRENDYOL_SELLER_ID: '123456',
  TRENDYOL_API_KEY: 'test-key',
  TRENDYOL_API_SECRET: 'test-secret',
  TRENDYOL_BASE_URL: fake.baseUrl,
});
