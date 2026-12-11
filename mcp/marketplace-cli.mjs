// Pazaryeri operasyon / canlı doğrulama CLI'ı (yol haritası madde 8a).
// Kullanım: npm run marketplace -- <komut> [seçenekler]
//   check                         bağlantı + kimlik doğrulaması (salt okunur tek istek)
//   plan  [--slug a --slug b]     fark planı — pazaryerine karşı salt okunur, hiçbir yazma yok
//   sync  [--slug a]              stok farkını iter; fiyat farkını onay kuyruğuna bırakır
//   approve <taskId> | reject <taskId>
// Kimlik bilgisi yalnız ortam değişkeninden okunur (README → "Pazaryeri senkronu": TRENDYOL_*) ve
// asla yazdırılmaz. `sync` ve `approve` pazaryerinde gerçek değişiklik yapar: önce `check`, sonra
// `plan`; ilk canlı denemede tek ürünle (--slug) ilerleyin.
import * as ops from './ops.mjs';
import { HUMAN } from './auth.mjs';

const ACTOR = 'human-cli';
const [command, ...rest] = process.argv.slice(2);
const slugs = rest.flatMap((x, i) => (x === '--slug' && rest[i + 1] ? [rest[i + 1]] : []));

async function main() {
  if (command === 'check') return ops.marketplaceCheck({ marketplace: 'trendyol' }, ACTOR, HUMAN.perms);
  if (command === 'plan' || command === 'sync') {
    return ops.marketplaceSync({ marketplace: 'trendyol', dryRun: command === 'plan', slugs }, ACTOR, HUMAN.perms);
  }
  if (command === 'approve' || command === 'reject') {
    const taskId = rest[0];
    if (!taskId || taskId.startsWith('--')) throw new Error(`${command} için görev kimliği (taskId) gerekli`);
    return command === 'approve'
      ? ops.approve({ taskId }, ACTOR, HUMAN.perms)
      : ops.reject({ taskId }, ACTOR, HUMAN.perms);
  }
  throw new Error(`Bilinmeyen komut: ${command ?? '(boş)'} — check | plan | sync | approve <taskId> | reject <taskId>`);
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (e) {
  console.error(`Hata: ${e.message}`);
  process.exit(1);
}
