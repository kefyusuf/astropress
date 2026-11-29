import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PostgresBuildJobRepository } from '../../src/builds/infrastructure/postgres-build-job.repository';
import { SkipTest } from './event-store.contract';
import { BuildJob } from '../../src/builds/domain/build-job';

// PG projection contract (issue #12 takip): DATABASE_URL yoksa veya sunucu erişilemezse atlanır
// (postgres-event-store.contract.spec pattern).
const url = process.env.DATABASE_URL;
const NOW = '2026-11-25T10:00:00.000Z';

let repo: PostgresBuildJobRepository | null = null;

async function make(): Promise<PostgresBuildJobRepository> {
  if (!url) throw new SkipTest('DATABASE_URL tanımlı değil — Postgres build job projection contract atlandı');
  const r = new PostgresBuildJobRepository(url);
  try {
    await r.init();
  } catch {
    await r.close().catch(() => {});
    throw new SkipTest('Postgres sunucusuna ulaşılamıyor');
  }
  await r.deleteAll(['b1', 'b2', 'x', 'y', 'o1', 'o2']);
  return r;
}

async function teardown(): Promise<void> {
  if (repo) {
    await repo.deleteAll(['b1', 'b2', 'x', 'y', 'o1', 'o2']).catch(() => {});
    await repo.close().catch(() => {});
    repo = null;
  }
}

const terminal = (id: string, fin: string) =>
  BuildJob.newQueued(id, NOW).markRunning(NOW).markSucceeded({ ok: true, exitCode: 0, logTail: 'ok' }, fin);

test('pg projection: save + findById round-trip', { timeout: 20000 }, async (t) => {
  repo = await make().catch((e) => { if (e instanceof SkipTest) { t.skip(e.message); return null; } throw e; });
  if (!repo) return;
  try {
    const job = BuildJob.newQueued('b1', NOW);
    await repo.save(job);
    const found = await repo.findById('b1');
    assert.equal(found?.id, 'b1');
    assert.equal(found?.status, 'queued');
    assert.equal(found?.createdAt, NOW);
    // version projection'da saklanır (issue #12 takip)
    assert.equal(found?.version, 1);
  } finally { await teardown(); }
});

test('pg projection: upsert + terminal alanlar round-trip', { timeout: 20000 }, async (t) => {
  repo = await make().catch((e) => { if (e instanceof SkipTest) { t.skip(e.message); return null; } throw e; });
  if (!repo) return;
  try {
    await repo.save(BuildJob.newQueued('b1', NOW));
    await repo.save(terminal('b1', NOW));
    const found = await repo.findById('b1');
    assert.equal(found?.status, 'succeeded');
    assert.equal(found?.exitCode, 0);
    assert.equal(found?.logTail, 'ok');
    assert.equal(found?.version, 3);
    assert.deepEqual((await repo.findAll()).map((j) => j.id), ['b1']);
  } finally { await teardown(); }
});

test('pg projection: replaceAll toplu yazım + deleteAll', { timeout: 20000 }, async (t) => {
  repo = await make().catch((e) => { if (e instanceof SkipTest) { t.skip(e.message); return null; } throw e; });
  if (!repo) return;
  try {
    await repo.replaceAll([terminal('x', NOW), BuildJob.newQueued('y', NOW)]);
    assert.deepEqual((await repo.findAll()).map((j) => j.id).sort(), ['x', 'y']);
    await repo.deleteAll(['x']);
    assert.deepEqual((await repo.findAll()).map((j) => j.id), ['y']);
    await repo.deleteAll(['yok']); // no-op
  } finally { await teardown(); }
});

test('pg projection: pruneTerminal keep-last-N', { timeout: 20000 }, async (t) => {
  repo = await make().catch((e) => { if (e instanceof SkipTest) { t.skip(e.message); return null; } throw e; });
  if (!repo) return;
  try {
    await repo.deleteAll(['o1', 'o2']);
    await repo.save(terminal('o1', '2026-11-25T09:00:00.000Z'));
    await repo.save(terminal('o2', '2026-11-25T10:00:00.000Z'));
    await repo.pruneTerminal(1);
    assert.deepEqual((await repo.findAll()).map((j) => j.id), ['o2']);
  } finally { await teardown(); }
});
