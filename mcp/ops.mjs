import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as store from './store.mjs';
import { defaultLocale, normalizeLang } from './config.mjs';
import { getMarketplace } from './marketplaces/index.mjs';

const require = createRequire(import.meta.url);

// Guardrail'ler tek kaynak: create/update status'u asla değiştirmez;
// yayın yalnız requestPublish -> approve (insan) zinciriyle olur;
// pazaryerine fiyat itmesi yalnız marketplace_sync -> approve (insan) zinciriyle olur (stok: commerce).
// RBAC: yetki matrisi sunucu tarafında zorunlu (perms). Reddedilen eylem audit'e yazılır.

function deny(actor, perms, key, detail) {
  if (!perms || !perms[key]) {
    store.audit(actor, 'denied', key + ' ' + detail);
    throw new Error('Yetki yok: ' + key);
  }
}

// Onay görevi türleri: kind alanı olmayan görev = yayın görevi (eski kayıtlarla uyum);
// MARKETPLACE_TASK_KIND = pazaryeri fiyat itmesi (aşağıda "Pazaryeri senkronu").
const MARKETPLACE_TASK_KIND = 'marketplace_price';

// Pazaryeri akışları ağ çağrısı içerir ve art arda sıralanır (iki eşzamanlı senkron aynı listeye
// çift push göndermesin). tasks.json'e dokunan bölümler await'siz senkron read-modify-write'dur:
// senkron ops'lar (requestPublish/reject/yayın approve'u) araya girse de kayıp güncelleme olmaz.
let marketplaceLock = Promise.resolve();
function withMarketplaceLock(fn) {
  const run = marketplaceLock.then(fn, fn); // önceki iş hata verse bile sıradaki çalışır
  marketplaceLock = run.catch(() => {});
  return run;
}

export function list({ collection, status } = {}) {
  return store.listContent(collection, status);
}

export function read({ collection, slug }) {
  return store.readContent(collection, slug);
}

export function create({ collection, title, excerpt, body, author, lang, translationOf }, actor = 'agent', perms) {
  deny(actor, perms, 'create', collection);
  const slug = store.uniqueSlug(collection, title);
  const data = {
    title, type: store.COLLECTIONS[collection], status: 'draft',
    author: author || (actor === 'human' ? 'İnsan' : 'Agent'),
    excerpt: excerpt || '',
    date: new Date().toISOString().slice(0, 10),
    seoTitle: '', seoDesc: '',
    lang: normalizeLang(lang),
    translationOf: translationOf || '',
  };
  if (collection === 'products') { data.price = 0; data.stock = 0; }
  store.writeContent(collection, slug, data, body || ('# ' + title + '\n\nTaslak — insan incelemesi bekliyor.\n'));
  store.audit(actor, 'create_content', collection + '/' + slug);
  return { slug, status: 'draft', note: 'Yayın için request_publish + approve_task gerekir.' };
}

export function update({ collection, slug, title, excerpt, body, seoTitle, seoDesc, price, stock, lang, translationOf }, actor = 'agent', perms) {
  deny(actor, perms, 'edit', collection + '/' + slug);
  const wantsCommerce = price !== undefined || stock !== undefined;
  if (wantsCommerce) deny(actor, perms, 'commerce', collection + '/' + slug);
  const { data, body: oldBody } = store.readContent(collection, slug);
  // Yayındaki kaydın İÇERİK düzenlemesi otomatik inceleme revizyonuna düşer: değişiklik
  // onay akışına (request_publish → approve) bağlanır; fiyat/stok güncellemesi yayın bozmaz.
  const contentEdited = title !== undefined || excerpt !== undefined || body !== undefined ||
    seoTitle !== undefined || seoDesc !== undefined || lang !== undefined || translationOf !== undefined;
  const wasPublished = data.status === 'published';
  if (wasPublished && contentEdited) data.status = 'review';
  if (title !== undefined) data.title = title;
  if (excerpt !== undefined) data.excerpt = excerpt;
  if (seoTitle !== undefined) data.seoTitle = seoTitle;
  if (seoDesc !== undefined) data.seoDesc = seoDesc;
  if (lang !== undefined) data.lang = normalizeLang(lang);
  if (translationOf !== undefined) data.translationOf = translationOf;
  if (collection === 'products' && wantsCommerce) {
    // YAML .nan/.inf ve negatif değerler: sayısal doğrulama yazım öncesinde.
    for (const [k, v] of [['price', price], ['stock', stock]]) {
      if (v === undefined) continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error('Geçersiz ' + k + ' (negatif veya sonlu olmayan değer)');
      data[k] = n;
    }
  }
  store.writeContent(collection, slug, data, body !== undefined ? body : oldBody);
  store.audit(actor, 'update_content', collection + '/' + slug);
  if (wasPublished && contentEdited) store.audit(actor, 'update_published_review', collection + '/' + slug);
  return {
    slug,
    status: data.status,
    ...(wasPublished && contentEdited ? { note: 'Yayındaki kayıt inceleme revizyonuna düşürüldü — yeniden yayın için request_publish + approve gerekir.' } : {}),
  };
}

export function remove({ collection, slug }, actor = 'agent', perms) {
  deny(actor, perms, 'delete', collection + '/' + slug);
  // Yayındaki kayıt delete yetkisiyle silinemez: insan onayı (publish) gerekir.
  const { data } = store.readContent(collection, slug);
  if (data.status === 'published') deny(actor, perms, 'publish', 'silme ' + collection + '/' + slug);
  store.deleteContent(collection, slug);
  store.audit(actor, 'delete_content', collection + '/' + slug);
  return { deleted: collection + '/' + slug };
}

export function requestPublish({ collection, slug }, actor = 'agent', perms) {
  deny(actor, perms, 'edit', collection + '/' + slug);
  const { data } = store.readContent(collection, slug);
  if (data.status === 'published') return { note: 'Zaten yayında.' };
  const tasks = store.readJSON('tasks.json', []);
  const pending = tasks.find((t) => t.status === 'approval' && t.collection === collection && t.slug === slug);
  if (pending) return { taskId: pending.id, status: 'approval', note: 'Bu kayıt için bekleyen onay görevi zaten var.' };
  const id = 'task-' + (tasks.length + 1) + '-' + Date.now().toString(36);
  tasks.push({
    id, collection, slug, title: data.title, status: 'approval', ts: new Date().toISOString(),
    requestedBy: actor,
    // TOCTOU (bait-and-switch) koruması: onay sırasında içerik değişmişse approve reddeder.
    contentHash: store.contentHash(collection, slug),
  });
  store.writeJSON('tasks.json', tasks);
  store.audit(actor, 'request_publish', collection + '/' + slug);
  return { taskId: id, status: 'approval' };
}

// approve/reject insan yetkisi ister (perms.publish). Agent'lar publish:false olduğundan
// kendi isteğini kendi onaylayamaz — delik sunucu tarafında kapalı.
// approve async'tir (pazaryeri görevi ağ çağrısı içerir); yayın yolu await'siz senkron
// read-modify-write olarak kalır (tasks.json'i tutan diğer senkron ops'larla yarışmaz).
export async function approve({ taskId }, actor = 'human', perms) {
  deny(actor, perms, 'publish', taskId);
  const tasks = store.readJSON('tasks.json', []);
  const t = tasks.find((x) => x.id === taskId);
  if (!t) throw new Error('Görev yok: ' + taskId);
  if (t.status !== 'approval') throw new Error('Görev onay beklemiyor: ' + t.status);
  // kind'ı olmayan görev = yayın görevi (eski kayıtlarla uyum).
  if (t.kind === MARKETPLACE_TASK_KIND) return withMarketplaceLock(() => approveMarketplacePrice(taskId, actor));
  // Bait-and-switch: onay isteğinden sonra içerik değiştiyse yayınlanmaz.
  if (t.contentHash && store.contentHash(t.collection, t.slug) !== t.contentHash) {
    store.audit(actor, 'approve_task', t.collection + '/' + t.slug + ' hash-uyumsuz');
    throw new Error('İçerik onay isteğinden sonra değişti — görevi reddedin ve yeniden isteyin: ' + taskId);
  }
  const { data, body } = store.readContent(t.collection, t.slug);
  data.status = 'published';
  store.writeContent(t.collection, t.slug, data, body);
  t.status = 'done';
  store.writeJSON('tasks.json', tasks);
  store.audit(actor, 'approve_task', t.collection + '/' + t.slug);
  return { taskId, published: t.collection + '/' + t.slug };
}

export function reject({ taskId }, actor = 'human', perms) {
  deny(actor, perms, 'publish', taskId);
  const tasks = store.readJSON('tasks.json', []);
  const t = tasks.find((x) => x.id === taskId);
  if (!t) throw new Error('Görev yok: ' + taskId);
  if (t.status !== 'approval') throw new Error('Görev onay beklemiyor: ' + t.status);
  t.status = 'rejected';
  store.writeJSON('tasks.json', tasks);
  store.audit(actor, 'reject_task', t.collection + '/' + t.slug);
  return { taskId, status: 'rejected', ...(t.kind === MARKETPLACE_TASK_KIND ? { marketplace: t.slug } : {}) };
}

export function tasks({ status } = {}) {
  const all = store.readJSON('tasks.json', []);
  return status ? all.filter((t) => t.status === status) : all;
}

// --- Pazaryeri senkronu (yol haritası madde 8a) ---
//
// Yayınlı ürünlerin fiyat/stokunu yerel → pazaryeri yönünde iter. Guardrail: stok doğrudan
// itilir (commerce yetkisi); fiyat değişikliği her zaman insan onay kuyruğuna düşer — kim
// isterse istesin. Onay görevi gönderilecek değerleri snapshot olarak tutar; approve ürün
// hash'lerini doğrular (TOCTOU): istekten sonra ürün değişmişse görev reddedilir, değişmemişse
// görevdeki değerler birebir push edilir (onay ile push arasındaki pencerede içerik değişse bile
// onaylanmamış bir değer pazaryerine gitmez).
//
// Eşleme: ürün frontmatter'ındaki `barcode`. Yalnız "kanonik" kayıt senkronlanır — yayınlı ve
// varsayılan dile ait (çeviri kayıtlarının kendi fiyat/stok'u var, senkron dışı). Barkod
// update_content'ten değiştirilemez: eşlemeyi yalnız insan (dosya/git) değiştirir; yoksa commerce
// yetkili bir agent barkodu başka bir liste kaydına çevirip o kaydın stokunu sıfırlayabilirdi.

// Ürünleri seçim/eşleme durumuna göre sınıflandırır: picked (senkronlanacak), skipped (nedeniyle), unmapped.
function marketplaceCandidates(slugs) {
  const picked = [];
  const skipped = [];
  const unmapped = [];
  const wanted = Array.isArray(slugs) && slugs.length ? slugs : null;
  const seen = new Set();
  for (const p of store.listContent('products')) {
    if (wanted && !wanted.includes(p.id)) continue;
    seen.add(p.id);
    const explicit = Boolean(wanted);
    // Trendyol barkod içindeki boşlukları birleştirir: eşleme aynı biçime normal edilir.
    const barcode = typeof p.barcode === 'string' ? p.barcode.replace(/\s+/g, '') : '';
    if (p.status !== 'published') {
      if (barcode || explicit) skipped.push({ slug: p.id, reason: `yayınlı değil (durum: ${p.status})` });
    } else if ((p.lang || defaultLocale) !== defaultLocale) {
      if (barcode || explicit) skipped.push({ slug: p.id, reason: 'çeviri kaydı — yalnız varsayılan dildeki kayıt senkronlanır' });
    } else if (!barcode) {
      if (explicit) skipped.push({ slug: p.id, reason: 'barkod eşlemesi yok (frontmatter: barcode)' });
      else unmapped.push(p.id);
    } else {
      picked.push({ slug: p.id, barcode, price: Number(p.price), stock: Number(p.stock) });
    }
  }
  for (const s of wanted ?? []) {
    if (!seen.has(s)) skipped.push({ slug: s, reason: 'ürün bulunamadı' });
  }
  return { picked, skipped, unmapped };
}

// Yerel değer ile pazaryerindeki güncel değer arasındaki fark (stok ve fiyat bağımsız).
function marketplaceDiff(picked, remote) {
  const stock = [];
  const price = [];
  const skipped = [];
  for (const p of picked) {
    const r = remote.get(p.barcode);
    if (!r) {
      skipped.push({ slug: p.slug, barcode: p.barcode, reason: 'pazaryerinde onaylı liste kaydı bulunamadı' });
      continue;
    }
    if (r.quantity !== p.stock) stock.push({ slug: p.slug, barcode: p.barcode, from: r.quantity, to: p.stock });
    if (r.salePrice !== p.price) price.push({ slug: p.slug, barcode: p.barcode, from: r.salePrice, to: p.price });
  }
  return { stock, price, skipped };
}

// Push + batch sonucu + audit. Hata durumunda da audit yazılır; hata aynen yükselir.
async function marketplacePush(client, items, actor, action, subject) {
  try {
    const { batchRequestIds } = await client.submit(items);
    const { completed, results } = await client.waitBatches(batchRequestIds, items);
    const ok = results.reduce((n, r) => n + r.items.filter((i) => i.ok).length, 0);
    const failed = results.flatMap((r) => r.items.filter((i) => !i.ok).map((i) => ({ barcode: i.barcode, reasons: i.failureReasons })));
    const status = completed ? 'COMPLETED' : 'IN_PROGRESS';
    store.audit(actor, action, `${subject} ${status} ok=${ok} basarisiz=${failed.length} batch=${batchRequestIds.join(',')}`);
    return { batchRequestIds, status, submitted: items.length, ok, failed };
  } catch (e) {
    store.audit(actor, action, `${subject} fail ${e.code ?? 'hata'}`);
    throw e;
  }
}

// Fiyat farkı → onay görevi. Aynı pazaryeri için bekleyen görev varsa yenisi açılmaz (mükerrer değil).
function requestMarketplacePrice(client, items, actor) {
  const tasks = store.readJSON('tasks.json', []);
  const pending = tasks.find((t) => t.status === 'approval' && t.kind === MARKETPLACE_TASK_KIND && t.slug === client.id);
  if (pending) return { taskId: pending.id, status: 'approval', note: 'Bu pazaryeri için bekleyen fiyat onayı zaten var.' };
  const id = `task-${tasks.length + 1}-${Date.now().toString(36)}`;
  tasks.push({
    id, kind: MARKETPLACE_TASK_KIND, collection: 'marketplace', slug: client.id,
    title: `${client.name} fiyat güncellemesi — ${items.length} ürün`,
    status: 'approval', ts: new Date().toISOString(), requestedBy: actor,
    // Onaylanan değerler görevde sabitlenir (snapshot); approve hash'leri doğrular.
    payload: { marketplace: client.id, items: items.map(({ slug, barcode, from, to }) => ({ slug, barcode, from, to })) },
    contentHashes: Object.fromEntries(items.map((i) => [i.slug, store.contentHash('products', i.slug)])),
  });
  store.writeJSON('tasks.json', tasks);
  store.audit(actor, 'request_marketplace_price', `${client.id} ${items.length} ürün`);
  return { taskId: id, status: 'approval' };
}

// Pazaryeri fiyat görevinin insan onayı (approve'tan gelir; publish yetkisi orada zorunlu).
// Push başarısızsa hata yükselir ve görev onayda kalır — insan tekrar deneyebilir.
async function approveMarketplacePrice(taskId, actor) {
  // Kilitten sonra yeniden okunur: ilk okumadan bu yana görev reddedilmiş/onanmış olabilir.
  const t = store.readJSON('tasks.json', []).find((x) => x.id === taskId);
  if (!t || t.kind !== MARKETPLACE_TASK_KIND || t.status !== 'approval') throw new Error('Görev onay beklemiyor');
  const items = Array.isArray(t.payload?.items) ? t.payload.items : [];
  const subject = `marketplace/${t.slug}`;
  const unchanged = (i) => {
    try { return store.contentHash('products', i.slug) === t.contentHashes?.[i.slug]; } catch { return false; }
  };
  if (!items.every(unchanged)) {
    store.audit(actor, 'approve_task', `${subject} hash-uyumsuz`);
    throw new Error(`İçerik onay isteğinden sonra değişti — görevi reddedin ve yeniden isteyin: ${taskId}`);
  }
  let client;
  try { client = getMarketplace(t.slug); }
  catch (e) {
    store.audit(actor, 'approve_task', `${subject} fail ${e.code ?? 'hata'}`);
    throw e;
  }
  // Yalnız salePrice gönderilir: stok ve listPrice (etiket fiyatı) dokunulmaz.
  const push = await marketplacePush(client, items.map((i) => ({ barcode: i.barcode, salePrice: i.to })), actor, 'approve_task', subject);
  const tasks = store.readJSON('tasks.json', []);
  const current = tasks.find((x) => x.id === taskId);
  if (current) {
    current.status = 'done';
    current.result = { marketplace: client.id, ...push };
    store.writeJSON('tasks.json', tasks);
  }
  return { taskId, pushed: { marketplace: client.id, ...push } };
}

// dryRun=true: yalnız fark planı (pazaryerine karşı salt okunur; hiçbir yazma çağrısı yapılmaz).
// dryRun=false: stok farkı doğrudan itilir (commerce yetkisi), fiyat farkı onay kuyruğuna düşer.
// approve/check gibi async: yetki reddi de rejected promise olarak yükselir.
// deps (yalnız test): getMarketplace'e iletilir ({ env, fetch, sleep, pollAttempts, pollIntervalMs }).
export async function marketplaceSync({ marketplace, dryRun = false, slugs }, actor = 'agent', perms, deps = {}) {
  deny(actor, perms, 'edit', `marketplace ${marketplace}`);
  return withMarketplaceLock(async () => {
    const client = getMarketplace(marketplace, deps);
    const { picked, skipped, unmapped } = marketplaceCandidates(slugs);
    const remote = picked.length ? await client.getListings(picked.map((p) => p.barcode)) : new Map();
    const diff = marketplaceDiff(picked, remote);
    const out = {
      marketplace: client.id, dryRun: Boolean(dryRun),
      stock: diff.stock, price: diff.price, skipped: [...skipped, ...diff.skipped], unmapped,
    };
    const summary = `${client.id} stok=${diff.stock.length} fiyat=${diff.price.length} atlanan=${out.skipped.length}`;
    if (!diff.stock.length && !diff.price.length) {
      out.note = picked.length ? 'Pazaryeri güncel — fark yok.' : 'Senkronlanacak eşlenmiş ürün yok (barkod eşlemesi / yayınlı kayıt bulunamadı).';
    }
    if (dryRun) {
      store.audit(actor, 'marketplace_plan', summary);
      return out;
    }
    if (diff.stock.length) {
      deny(actor, perms, 'commerce', `marketplace stok ${client.id}`);
      out.stockPush = await marketplacePush(client, diff.stock.map((i) => ({ barcode: i.barcode, quantity: i.to })), actor, 'marketplace_stock', client.id);
    }
    if (diff.price.length) out.priceTask = requestMarketplacePrice(client, diff.price, actor);
    store.audit(actor, 'marketplace_sync', summary);
    return out;
  });
}

// Bağlantı + kimlik doğrulama denetimi (pazaryerine salt okunur tek istek). Kimlik bilgisi yanıta dahil değil.
export async function marketplaceCheck({ marketplace }, actor = 'agent', perms, deps = {}) {
  deny(actor, perms, 'edit', `marketplace ${marketplace}`);
  const client = getMarketplace(marketplace, deps);
  const started = Date.now();
  try { await client.ping(); }
  catch (e) {
    store.audit(actor, 'marketplace_check', `${client.id} fail ${e.code ?? 'hata'}`);
    throw e;
  }
  store.audit(actor, 'marketplace_check', `${client.id} ok`);
  return { marketplace: client.id, ok: true, latencyMs: Date.now() - started };
}

export function build(actor = 'agent', perms) {
  deny(actor, perms, 'build', 'astro build');
  // astro CLI entry versiyonla değişir (5: astro.js, 7: bin/astro.mjs) → package.json bin'den çöz.
  const astroPkg = require('astro/package.json');
  const binRel = typeof astroPkg.bin === 'string' ? astroPkg.bin : astroPkg.bin.astro;
  const astroCli = path.join(path.dirname(require.resolve('astro/package.json')), binRel);
  const r = spawnSync(process.execPath, [astroCli, 'build'], { cwd: store.ROOT, encoding: 'utf8', timeout: 180000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const ok = r.status === 0;
  store.audit(actor, 'run_build', ok ? 'ok' : 'fail');
  return { ok, tail: out.split('\n').slice(-8).join('\n') };
}

export function audit({ limit } = {}) {
  return store.readAudit(limit || 20);
}