import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import matter from 'gray-matter';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
// Testler gerçek içerik/state'e dokunmadan izole temp dizinlere yönlendirebilsin diye env override.
export const CONTENT = process.env.ASTROPRESS_CONTENT || path.join(ROOT, 'src', 'content');
export const STATE = process.env.ASTROPRESS_STATE || path.join(ROOT, '.astropress');
export const COLLECTIONS = { blog: 'post', products: 'product', pages: 'page' };

// gray-matter v4, ---js / ---javascript frontmatter bloklarını eval ile çalıştırır (RCE).
// Motorları kalıcı diyete sok: JS frontmatter içeren dosya kod çalıştırmaz, hata fırlatır.
const jsEngineDenied = () => { throw new Error('JS frontmatter motoru devre dışı (güvenlik)'); };
const SAFE_MATTER_OPTIONS = { engines: { js: jsEngineDenied, javascript: jsEngineDenied } };
const safeMatterRead = (file) => matter.read(file, SAFE_MATTER_OPTIONS);

const TR = { 'ğ': 'g', 'ü': 'u', 'ş': 's', 'ö': 'o', 'ç': 'c', 'ı': 'i', 'Ğ': 'g', 'Ü': 'u', 'Ş': 's', 'Ö': 'o', 'Ç': 'c', 'İ': 'i' };
export function slugify(s) {
  return String(s)
    .replace(/[ğüşöçıĞÜŞÖÇİ]/g, (c) => TR[c])
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60) || 'icerik';
}

function fileFor(collection, slug) {
  if (!COLLECTIONS[collection]) throw new Error('Bilinmeyen collection: ' + collection);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error('Geçersiz slug: ' + slug);
  return path.join(CONTENT, collection, slug + '.md');
}

export function listContent(collection, status) {
  if (collection && !COLLECTIONS[collection]) throw new Error('Bilinmeyen collection: ' + collection);
  const cols = collection ? [collection] : Object.keys(COLLECTIONS);
  const out = [];
  for (const c of cols) {
    const dir = path.join(CONTENT, c);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      const { data } = safeMatterRead(path.join(dir, f));
      if (status && data.status !== status) continue;
      out.push({ id: f.replace(/\.md$/, ''), collection: c, type: COLLECTIONS[c], ...data });
    }
  }
  return out;
}

export function readContent(collection, slug) {
  const p = fileFor(collection, slug);
  if (!fs.existsSync(p)) throw new Error('İçerik yok: ' + collection + '/' + slug);
  const { data, content } = safeMatterRead(p);
  return { data, body: content };
}

export function writeContent(collection, slug, data, body) {
  const p = fileFor(collection, slug);
  atomicWrite(p, matter.stringify(body || '', data));
  return p;
}

export function deleteContent(collection, slug) {
  const p = fileFor(collection, slug);
  if (!fs.existsSync(p)) throw new Error('İçerik yok: ' + collection + '/' + slug);
  fs.unlinkSync(p);
}

export function uniqueSlug(collection, title) {
  let base = slugify(title);
  let slug = base;
  let n = 2;
  while (fs.existsSync(fileFor(collection, slug))) slug = base + '-' + n++;
  return slug;
}

export function ensureState() { fs.mkdirSync(STATE, { recursive: true }); }
export function readJSON(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(STATE, name), 'utf8')); }
  catch { return fallback; }
}

// Atomic write (issue #13 takip): tmp + rename — crash mid-write truncated dosya bırakmaz.
// Benzersiz tmp adı: eşzamanlı yazımlar aynı tmp'yi ezemez. rename sonrası tmp yoktur; finally
// bloğu yalnız rename BAŞARISIZSA kalıntıyı temizler. SYNC tutulur: ops akışları run-to-completion
// senkron — tek proseste kritik bölüm bu zaten; async lock contract'ı bozar (yazım microtask'a
// ertelenir). Cross-process torn-file koruması atomic rename'den gelir (MoveFileEx replace atomic).
function atomicWrite(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, p);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* rename başarılıysa tmp zaten yok */ }
  }
}

export function writeJSON(name, obj) {
  ensureState();
  atomicWrite(path.join(STATE, name), JSON.stringify(obj, null, 2));
}

// Onay öncesi değişimi yakalamak için ham dosya baytlarının SHA-256'sı (TOCTOU koruması).
export function contentHash(collection, slug) {
  const p = fileFor(collection, slug);
  if (!fs.existsSync(p)) throw new Error('İçerik yok: ' + collection + '/' + slug);
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

const AUDIT_MAX_BYTES = 1024 * 1024;

// Append-only NDJSON: eşzamanlı yazımda kayıp yok, 200-kayıt kırpma audit geçmişini silmez.
// Boyut eşiği aşılınca audit.jsonl → audit.jsonl.1 rotasyonu (eski .1 ezilir; best-effort).
export function audit(actor, action, detail) {
  ensureState();
  const entry = { ts: new Date().toISOString(), actor: String(actor), action, detail: String(detail ?? '') };
  const p = path.join(STATE, 'audit.jsonl');
  fs.appendFileSync(p, JSON.stringify(entry) + '\n', 'utf8');
  try {
    if (fs.statSync(p).size > AUDIT_MAX_BYTES) {
      if (fs.existsSync(p + '.1')) fs.unlinkSync(p + '.1');
      fs.renameSync(p, p + '.1');
    }
  } catch { /* rotasyon best-effort — yazının kendisi başarılı oldu */ }
}

export function readAudit(limit = 20) {
  const p = path.join(STATE, 'audit.jsonl');
  let lines;
  try { lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean); }
  catch {
    // Eski audit.json ile geriye uyumlu okuma (yalnız jsonl yokken).
    try { return JSON.parse(fs.readFileSync(path.join(STATE, 'audit.json'), 'utf8')).slice(-limit); }
    catch { return []; }
  }
  return lines.slice(-limit).map((l) => {
    try { return JSON.parse(l); }
    catch { return { ts: '', actor: '?', action: 'corrupt-line', detail: l.slice(0, 200) }; }
  });
}