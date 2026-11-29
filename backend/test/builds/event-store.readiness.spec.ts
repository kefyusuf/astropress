import 'reflect-metadata';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { ReadinessState } from '../../src/health/readiness-state';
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
  const provider = eventStoreProvider as { useFactory: (pool: Pool | null, r: ReadinessState) => Promise<EventStore> };
  const readiness = new ReadinessState();
  // Kapalı port → anında ECONNREFUSED; init catch → warn + degraded, throw YOK.
  // Paylaşımlı pool (issue #13 takip): factory Pool alır — test kendi kapalı-port pool'unu kurar.
  const pool = new Pool({ connectionString: 'postgres://astropress:astropress@127.0.0.1:1/none' });
  try {
    const store = await provider.useFactory(pool, readiness);
    assert.ok(store, 'degraded boot store instance döndürmeli (brick yok)');
    assert.equal(readiness.snapshot().components.eventStore, 'degraded');
    await (store as PostgresEventStore).close();
  } finally {
    await pool.end().catch(() => {});
  }
});