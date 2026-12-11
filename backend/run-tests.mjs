import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// node --test glob expansion yalnız Node 21+; Node 20 quoted glob'u literal path sayar
// ("Could not find"). dizin argümanı ve default discovery de uygun değil (kaynak .ts'leri
// çalıştırır). Bu yüzden dist/test altındaki .spec.js'leri fs ile bulup explicit veriyoruz.
function collect(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...collect(p));
    else if (e.name.endsWith('.spec.js')) out.push(p);
  }
  return out;
}

const files = collect(join('dist', 'test')).sort();
// Suite-level bound (issue #13 takip CI notu): tek test'in hang'i tüm CI'ı sonsuz bekletmesin.
// Zaman aşımında SIGKILL → kalan log görünür → hang eden spec teşhis edilebilir (fail > sonsuz bekleme).
const SUITE_TIMEOUT_MS = 15 * 60 * 1000;
// Coverage (issue #16 takip): `npm run coverage` → node --experimental-test-coverage pass-through.
// Yalnız dist/src raporlanır (test dosyaları değil); eşik yok — gate değil, rapor.
const coverageArgs = process.argv.includes('--coverage')
  ? ['--experimental-test-coverage', '--test-coverage-include=dist/src/**']
  : [];
const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...coverageArgs, ...files], {
  stdio: 'inherit',
  timeout: SUITE_TIMEOUT_MS,
  killSignal: 'SIGKILL',
});
if (r.signal === 'SIGKILL') {
  console.error(`\n[run-tests] suite ${SUITE_TIMEOUT_MS / 1000}s içinde bitmedi — SIGKILL (hangi spec'te kaldığı log'daki son testten görülür)`);
}
process.exit(r.status ?? 1);
