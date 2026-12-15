// Pazaryeri bağlaçlarının ortak hata tipi (yol haritası madde 8a).
// `code` makine tarafından, `message` insan tarafından okunur; message'a kimlik bilgisi asla
// karışmaz (adaptör, pazaryerinden gelen metni gizlilere karşı ayıklar).
// `status` bizim HTTP katmanımızın yanıt kodudur: yapılandırma hatası 400, pazaryeri kaynaklı
// her şey 502 — admin API'miz pazaryeri adına 401/429 döndürmez (oturum/limit akışlarımızı
// karıştırmasın); üstteki gerçek durum kodu `upstreamStatus` alanında durur.
export class MarketplaceError extends Error {
  constructor(code, message, { upstreamStatus, retryAfter } = {}) {
    super(message);
    this.name = 'MarketplaceError';
    this.code = code;
    this.status = code === 'not_configured' ? 400 : 502;
    this.upstreamStatus = upstreamStatus;
    this.retryAfter = retryAfter;
  }
}
