import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuildQueue, closeBuildQueue } from '../../src/builds/infrastructure/bullmq/build-queue';

// bullmq >=6: Queue 'error' olayını dinleyici olsa da olmasa da yayar; dinleyici yoksa ham hata yığınını
// console.error'a basar (Redis kesintisinde her yeniden denemede bir yığın — issue #16 "hata seli" ilkesine
// aykırı). createBuildQueue sessiz dinleyici takar; bağlantı hataları createRedisConnection'da rate-limit'li
// ve yapılandırılmış biçimde loglanır. Gerçek Redis gerekmez (kasıtlı unreachable address).
test('build-queue: Redis unreachable iken ham hata yığını basılmaz (queue error dinleyicisi)', async () => {
  const printed: unknown[][] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { printed.push(args); };
  try {
    const queue = createBuildQueue('redis://127.0.0.1:6390', 50); // nothing listening
    await new Promise((r) => setTimeout(r, 1500)); // ilk bağlanma denemesi hemen ECONNREFUSED olur
    await closeBuildQueue(queue);
  } finally {
    console.error = orig;
  }
  assert.deepEqual(printed, [], 'console.error çağrılmamalı');
});
