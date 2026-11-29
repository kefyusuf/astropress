import 'reflect-metadata';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ReadinessState } from '../../src/health/readiness-state';
import { SharedPostgresPool } from '../../src/infrastructure/postgres-pool';
import type { EventStore } from '../../src/builds/application/ports';
import type { PostgresEventStore } from '../../src/builds/infrastructure/postgres-event-store';

// PG-down full boot sites factory'de brick olur (init catch'siz, kapsam-dışı) → ES factory
// seam testi doğru seviye (spec karar 10). Storage axis import-time → env önce, dinamik import sonra.
const origStorage = process.env.ASTROPRESS_STORAGE;
afterEach(() => {
  if (origStorage === undefined) delete process.env.ASTROPRESS_STORAGE;
  else process.env.ASTROPRESS_STORAGE = origStorage;
});

test('eventStoreProvider (postgres): init fail → store döner + eventStore degraded (boot-safe)', async () => {
  process.env.ASTROPRESS_STORAGE = 'postgres';
  const { eventStoreProvider } = await import('../../src/builds/builds.module');
  const provider = eventStoreProvider as { useFactory: (poolRef: SharedPostgresPool, r: ReadinessState) => Promise<EventStore> };
  const readiness = new ReadinessState();
  // Kapalı port → anında ECONNREFUSED; init catch → warn + degraded, throw YOK.
  // Paylaşımlı pool (issue #13 takip): factory lazy holder alır — DATABASE_URL'i geçici
  // kapalı porta yönlendirip holder.pool'un oraya bağlanmasını sağlarız.
  const origUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://astropress:astropress@127.0.0.1:1/none';
  const holder = new SharedPostgresPool();
  try {
    const store = await provider.useFactory(holder, readiness);
    assert.ok(store, 'degraded boot store instance döndürmeli (brick yok)');
    assert.equal(readiness.snapshot().components.eventStore, 'degraded');
    await (store as PostgresEventStore).close();
  } finally {
    process.env.DATABASE_URL = origUrl;
    await holder.onApplicationShutdown();
  }
});