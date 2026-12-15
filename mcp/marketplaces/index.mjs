import { MarketplaceError } from './errors.mjs';
import { createTrendyolClient, TRENDYOL_BASE_URL, TRENDYOL_ID, TRENDYOL_NAME } from './trendyol.mjs';

// Pazaryeri kayıt defteri + yapılandırma (yol haritası madde 8a).
//
// Kimlik bilgisi YALNIZ ortam değişkeninden okunur ve çağrı anında çözülür (import anında değil):
// koda, diske, loga ve audit'e asla yazılmaz. Base URL yalnız env'den gelir — tool/HTTP argümanından
// alınmaz (kullanıcı girdisiyle sunucuyu rastgele adrese istek attırma kapısı kapalı); üretimde
// https zorunlu, http yalnız yerel sözleşme testlerinin kullandığı loopback adreslerinde serbest.
//
// Trendyol env: TRENDYOL_SELLER_ID, TRENDYOL_API_KEY, TRENDYOL_API_SECRET (zorunlu);
// TRENDYOL_BASE_URL (stage: https://stageapigw.trendyol.com/integration), TRENDYOL_USER_AGENT (isteğe bağlı).

export const MARKETPLACES = [TRENDYOL_ID];
export const MARKETPLACE_NAMES = { [TRENDYOL_ID]: TRENDYOL_NAME };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const envValue = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function checkBaseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new MarketplaceError('not_configured', 'TRENDYOL_BASE_URL geçerli bir URL olmalı'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new MarketplaceError('not_configured', 'TRENDYOL_BASE_URL https olmalı (http yalnız yerel test için loopback adresinde)');
  }
  return u.href.replace(/\/+$/, '');
}

function trendyolFromEnv(env, deps) {
  const sellerId = envValue(env.TRENDYOL_SELLER_ID);
  const apiKey = envValue(env.TRENDYOL_API_KEY);
  const apiSecret = envValue(env.TRENDYOL_API_SECRET);
  if (!sellerId || !apiKey || !apiSecret) {
    throw new MarketplaceError('not_configured', 'Trendyol yapılandırılmamış: TRENDYOL_SELLER_ID, TRENDYOL_API_KEY ve TRENDYOL_API_SECRET ortam değişkenleri gerekli');
  }
  if (!/^\d+$/.test(sellerId)) throw new MarketplaceError('not_configured', 'TRENDYOL_SELLER_ID yalnız rakamlardan oluşmalı');
  if (apiKey.includes(':') || apiSecret.includes(':')) {
    throw new MarketplaceError('not_configured', 'Trendyol API Key / API Secret içinde ":" bulunamaz (Basic kimlik ayracı)');
  }
  // Varsayılan User-Agent ("<sellerId> - SelfIntegration") adaptörde; env yalnız istenirse ezer.
  return createTrendyolClient({
    sellerId, apiKey, apiSecret,
    baseUrl: checkBaseUrl(envValue(env.TRENDYOL_BASE_URL) || TRENDYOL_BASE_URL),
    userAgent: envValue(env.TRENDYOL_USER_AGENT),
    ...deps,
  });
}

// deps (yalnız test): { env, fetch, sleep, pollAttempts, pollIntervalMs, timeoutMs }.
export function getMarketplace(id, deps = {}) {
  const { env = process.env, ...clientDeps } = deps;
  if (id === TRENDYOL_ID) return trendyolFromEnv(env, clientDeps);
  throw new MarketplaceError('not_configured', `Bilinmeyen pazaryeri: ${String(id)}`);
}
