import { MarketplaceError } from './errors.mjs';

// Trendyol Product V2 — fiyat/stok adaptörü (yol haritası madde 8a). Doküman:
// https://developers.trendyol.com/v2.0/reference/updatepriceandinventory
//
// Saf HTTP katmanı: fs yok, durum tutmaz. Kimlik bilgisi yalnız Authorization başlığında yaşar;
// hata mesajına, dönüş değerine ve (dolayısıyla) audit'e sızmaz — pazaryerinden gelen metin
// gizlilere karşı ayıklanır. fetch/baseUrl/timeoutMs enjekte edilebilir: sözleşme testleri yerel
// sahte sunucu çalıştırır, canlı doğrulama CLI ile yapılır (README → "Pazaryeri senkronu").
// Not: V1 (api.trendyol.com/sapigw) ürün servisleri 15 Eylül 2026'da kapandı; yalnız V2 (apigw).

export const TRENDYOL_BASE_URL = 'https://apigw.trendyol.com/integration';
export const TRENDYOL_ID = 'trendyol';
export const TRENDYOL_NAME = 'Trendyol';
const READ_BATCH = 50; // inventory-and-price: barcodes filtresi en fazla 50
const PAGE_SIZE = 100; // inventory-and-price: size üst sınırı 100
const WRITE_BATCH = 1000; // price-and-inventory: items en fazla 1000
const MAX_PAGES = 100; // sayfalama döngüsü sigortası (bozuk totalPages'e karşı)
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTrendyolClient({
  sellerId, apiKey, apiSecret, baseUrl = TRENDYOL_BASE_URL,
  // User-Agent zorunlu (eksikse Trendyol 403 verir); varsayılan doküman biçimi "<sellerId> - SelfIntegration".
  userAgent = `${sellerId} - SelfIntegration`,
  fetch: fetchImpl = globalThis.fetch, timeoutMs = 15000,
  pollAttempts = 10, pollIntervalMs = 1000, sleep = defaultSleep,
}) {
  // Basic kimlik: kullanıcı adı API Key, parola API Secret Key.
  const auth = `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, 'utf8').toString('base64')}`;
  // Üst taraftan gelen her metin (hata mesajı, failureReason) yanıta girmeden ayıklanır.
  const clean = (text) => [apiKey, apiSecret].reduce((acc, s) => (s ? acc.split(s).join('***') : acc), String(text ?? ''));

  async function request(method, pathname, { query, body } = {}) {
    const url = new URL(baseUrl.replace(/\/+$/, '') + pathname);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, String(v));
    let res;
    let text;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Authorization: auth, 'User-Agent': userAgent, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error', // Authorization başka bir host'a (yönlendirmeyle) taşınmasın
      });
      text = await res.text();
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw new MarketplaceError('timeout', `Trendyol zaman aşımı (${timeoutMs} ms)`);
      }
      const code = String(e?.cause?.code ?? '');
      const reason = /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : '';
      throw new MarketplaceError('unavailable', `Trendyol servisine ulaşılamadı${reason}`);
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }

    if (res.status === 401 || res.status === 403) {
      throw new MarketplaceError('auth', `Trendyol kimlik doğrulaması reddedildi (${res.status}) — API Key / API Secret, satıcı ID ve IP allowlist ayarlarını kontrol edin`, { upstreamStatus: res.status });
    }
    if (res.status === 429) {
      const retryAfter = Number(data?.retryAfter ?? res.headers.get('retry-after')) || undefined;
      throw new MarketplaceError('rate_limit', 'Trendyol istek limiti aşıldı (429) — bir süre sonra yeniden deneyin', { upstreamStatus: 429, retryAfter });
    }
    if (res.status >= 500) {
      throw new MarketplaceError('unavailable', `Trendyol servisi geçici olarak kullanılamıyor (${res.status})`, { upstreamStatus: res.status });
    }
    if (!res.ok) {
      const messages = Array.isArray(data?.errors)
        ? data.errors.map((e) => clean(e?.message ?? e?.key ?? '')).filter(Boolean).join('; ')
        : '';
      throw new MarketplaceError('request', `Trendyol isteği reddedildi (${res.status})${messages ? `: ${messages}` : ''}`, { upstreamStatus: res.status });
    }
    return data;
  }

  // Onaylı liste kayıtlarının güncel fiyat/stok'u, barkoda indekslenmiş olarak.
  const num = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

  async function getListings(barcodes) {
    const found = new Map();
    for (let i = 0; i < barcodes.length; i += READ_BATCH) {
      const batch = barcodes.slice(i, i + READ_BATCH);
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = await request('GET', `/product/sellers/${sellerId}/products/approved/inventory-and-price`, {
          query: { barcodes: batch.join(','), page, size: PAGE_SIZE },
        });
        const content = Array.isArray(data?.content) ? data.content : [];
        for (const c of content) {
          // Varyant kayıtları barcode/salePrice/listPrice/quantity taşır; arşivlenmiş varyant yok sayılır.
          for (const v of c?.variants || [c]) {
            if (v?.barcode === undefined || v?.barcode === null || v.archived) continue;
            found.set(String(v.barcode), { salePrice: num(v.salePrice), listPrice: num(v.listPrice), quantity: num(v.quantity) });
          }
        }
        // Sayfalama alanının yeri (kökte / page altında nesne) dokümante edilmediğinden ikisine de bakılır.
        // Not: kökteki `page` bir sayıdır (mevcut sayfa) — totalPages daima ayrı alan.
        const pg = data?.page;
        const totalPages = Number(typeof pg === 'object' && pg !== null ? pg.totalPages : data?.totalPages);
        if (Number.isFinite(totalPages) ? page + 1 >= totalPages : content.length < PAGE_SIZE) break;
      }
    }
    return found;
  }

  // Fiyat/stok yazma isteği. Yalnız barkod zorunlu: quantity ve/veya salePrice verilir.
  // Zaman uyumsuzdur: kabul = 200 + batchRequestId; sonuç getBatchResult/waitBatches ile.
  // Trendyol aynı (değişmemiş) isteği 15 dakika içinde reddeder; ops yalnız uzak değerden fark olduğunda yazar.
  async function submit(items) {
    const batchRequestIds = [];
    for (let i = 0; i < items.length; i += WRITE_BATCH) {
      const data = await request('POST', `/inventory/sellers/${sellerId}/products/price-and-inventory`, {
        body: { items: items.slice(i, i + WRITE_BATCH) },
      });
      if (!data?.batchRequestId) throw new MarketplaceError('unavailable', 'Trendyol toplu istek kimliği (batchRequestId) döndürmedi');
      batchRequestIds.push(String(data.batchRequestId));
    }
    return { batchRequestIds };
  }

  // Batch sonucu: { status: COMPLETED|IN_PROGRESS, items[{barcode, ok, failureReasons[]}] }.
  // requestItem'in biçimi (nesne / JSON metni) dokümante edilmediğinden ikisine de hazırız.
  async function getBatchResult(batchRequestId, requested = []) {
    let data;
    try {
      data = await request('GET', `/product/sellers/${sellerId}/products/batch-requests/${encodeURIComponent(batchRequestId)}`);
    } catch (e) {
      // Yeni gönderilen batch kısa süre görünmeyebilir: 404 = henüz işlenmiyor say.
      if (e.code === 'request' && e.upstreamStatus === 404) return { status: 'IN_PROGRESS', items: [] };
      throw e;
    }
    const items = (Array.isArray(data?.items) ? data.items : []).map((it, i) => {
      let sent = it?.requestItem;
      if (typeof sent === 'string') {
        try { sent = JSON.parse(sent); } catch { sent = null; }
      }
      const reasons = Array.isArray(it?.failureReasons)
        ? it.failureReasons.map((r) => clean(typeof r === 'string' ? r : r?.message ?? r?.key ?? '')).filter(Boolean)
        : [];
      return { barcode: String(sent?.barcode ?? requested[i]?.barcode ?? ''), ok: it?.status === 'SUCCESS', failureReasons: reasons };
    });
    return { status: data?.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS', items };
  }

  // Tüm batch'ler COMPLETED olana kadar (üst sınır: pollAttempts) yoklar.
  async function waitBatches(batchRequestIds, requested = []) {
    let results = [];
    for (let attempt = 0; attempt < pollAttempts; attempt++) {
      results = [];
      for (const id of batchRequestIds) results.push(await getBatchResult(id, requested));
      if (results.every((r) => r.status === 'COMPLETED')) return { completed: true, results };
      await sleep(pollIntervalMs);
    }
    return { completed: false, results };
  }

  // Bağlantı + kimlik doğrulaması: tek sayfalık salt okunur istek. Kimlik bilgisi yanıta dahil değil.
  async function ping() {
    await request('GET', `/product/sellers/${sellerId}/products/approved/inventory-and-price`, { query: { page: 0, size: 1 } });
    return { ok: true };
  }

  return { id: TRENDYOL_ID, name: TRENDYOL_NAME, ping, getListings, submit, getBatchResult, waitBatches };
}
