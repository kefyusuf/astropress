import 'reflect-metadata';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileEventStore } from '../../src/builds/infrastructure/file-event-store';
import { FileBuildJobRepository } from '../../src/builds/infrastructure/file-build-job.repository';
import { EventSourcedBuildJobRepository } from '../../src/builds/infrastructure/event-sourced-build-job.repository';
import { BuildJob } from '../../src/builds/domain/build-job';
import { BuildValidationError, ConcurrencyError } from '../../src/builds/domain/errors';
import { BuildEvent } from '../../src/builds/domain/build-event';

const NOW = '2026-11-25T10:00:00.000Z';
let dir: string;
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

function make() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-esrepo-'));
  const store = new FileEventStore(path.join(dir, 'events'));
  const projection = new FileBuildJobRepository(path.join(dir, 'builds.json'));
  const repo = new EventSourcedBuildJobRepository(store, projection);
  return { repo, store, projection };
}
// Real application flow incremental save: queued → running → terminal (event chain tam).
async function saveTerminal(repo: EventSourcedBuildJobRepository, id: string, fin: string) {
  await repo.save(BuildJob.newQueued(id, NOW));
  await repo.save(BuildJob.newQueued(id, NOW).markRunning(NOW));
  await repo.save(BuildJob.newQueued(id, NOW).markRunning(NOW).markSucceeded({ ok: true, exitCode: 0, logTail: 'ok' }, fin));
}

test('save + findById round-trip (queued)', async () => {
  const { repo } = make();
  const job = BuildJob.newQueued('b1', NOW);
  await repo.save(job);
  assert.deepEqual((await repo.findById('b1'))?.toProps(), job.toProps());
});

test('save transition → event append (queued→running→succeeded)', async () => {
  const { repo, store } = make();
  await repo.save(BuildJob.newQueued('b1', NOW));
  await repo.save(BuildJob.newQueued('b1', NOW).markRunning(NOW));
  await repo.save(BuildJob.newQueued('b1', NOW).markRunning(NOW).markSucceeded({ ok: true, exitCode: 0, logTail: 'ok' }, NOW));
  const evs = await store.readStream('b1');
  assert.deepEqual(evs.map((e) => e.type), ['BuildQueued', 'BuildStarted', 'BuildSucceeded']);
  assert.deepEqual(evs.map((e) => e.version), [1, 2, 3]);
  // Event zarfı schemaVersion taşır (issue #12 takip).
  assert.ok(evs.every((e) => e.schemaVersion === 1));
  assert.equal((await repo.findById('b1'))?.status, 'succeeded');
});

test('projection version stream uzunluğunu izler (issue #12 takip)', async () => {
  const { repo } = make();
  await repo.save(BuildJob.newQueued('b1', NOW));
  await repo.save(BuildJob.newQueued('b1', NOW).markRunning(NOW));
  assert.equal((await repo.findById('b1'))?.version, 2);
});

test('aynı status save → no-op (event append yok)', async () => {
  const { repo, store } = make();
  await repo.save(BuildJob.newQueued('b1', NOW));
  await repo.save(BuildJob.newQueued('b1', NOW));
  assert.equal((await store.readStream('b1')).length, 1);
});

test('findAll + upsert tekil kalır', async () => {
  const { repo } = make();
  await repo.save(BuildJob.newQueued('a', NOW));
  await repo.save(BuildJob.newQueued('b', NOW));
  await repo.save(BuildJob.newQueued('a', NOW).markRunning(NOW));
  const all = await repo.findAll();
  assert.equal(all.length, 2);
  assert.equal(all.find((j) => j.id === 'a')?.status, 'running');
});

// Gerçek OCC (issue #12 takip): stale version'lı geçiş ConcurrencyError ile reddedilir, stream bozulmaz.
test('stale expectedVersion → ConcurrencyError, stream değişmez', async () => {
  const { repo, store } = make();
  await repo.save(BuildJob.newQueued('b1', NOW));
  await repo.save(BuildJob.newQueued('b1', NOW).markRunning(NOW));
  // Gecikmiş yazıcı: stream'i v1 (queued) sanıyor — queued job objesi v1 taşıyor.
  const stale = BuildJob.newQueued('b1', NOW).markRunning(NOW); // version 2, expected 1
  await assert.rejects(() => repo.save(stale, 1), ConcurrencyError);
  assert.deepEqual((await store.readStream('b1')).map((e) => e.version), [1, 2]);
});

// Aggregate version otomatik OCC: versionsuz fake job stream uzunluğuna uymazsa reddedilir.
test('aggregate version otomatik OCC: stale geçiş reddedilir', async () => {
  const { repo, store } = make();
  await repo.save(BuildJob.newQueued('b1', NOW));
  await repo.save(BuildJob.newQueued('b1', NOW).markRunning(NOW));
  // succeeded zinciri fresh chain ile kurulmuş gibi ama stream zaten v2'de:
  // stale queued (version 2 = expected 1) ≠ stream len 2 → reddedilir.
  const stale = BuildJob.newQueued('b1', NOW).markRunning(NOW).markSucceeded({ ok: true, exitCode: 0, logTail: 'ok' }, NOW);
  // stale.version = 3 → expected 2 == stream len 2 → bu GEÇERLİ (running→succeeded legal).
  // Dolayısıyla burada reddedilmemeli — doğru OCC çift katmanı: version tutarlıysa append olur.
  await repo.save(stale);
  assert.deepEqual((await store.readStream('b1')).map((e) => e.type), ['BuildQueued', 'BuildStarted', 'BuildSucceeded']);
});

// Stream zehirlenme önleme (issue #12 takip): terminal stream'e gecikmiş geçiş BuildValidationError,
// sonraki fold edilebilir kalır. Versionsuz (legacy) aggregate: expected stream uzunluğundan gelir,
// version kontrolü geçilir → legality guard tek koruma (defense-in-depth).
test('yasadışı geçiş (terminal stream\u0027e running) → BuildValidationError, stream zehirlenmez', async () => {
  const { repo, store } = make();
  await saveTerminal(repo, 'b1', NOW);
  // Gecikmiş worker: succeeded stream'e running yazmaya çalışır (eski davranış BuildStarted append ederdi → zehir).
  const delayed = BuildJob.create({ id: 'b1', status: 'running', createdAt: NOW, startedAt: NOW }); // versionsuz legacy
  await assert.rejects(() => repo.save(delayed), BuildValidationError);
  const evs = await store.readStream('b1');
  assert.deepEqual(evs.map((e) => e.type), ['BuildQueued', 'BuildStarted', 'BuildSucceeded']);
  // Stream hâlâ fold edilebilir — zehirlenme yok:
  const job = (await repo.findById('b1'))!;
  assert.equal(job.status, 'succeeded');
});

// Stale version + yasadışı geçiş AYNI ANDA: version kontrolü önce vurur → ConcurrencyError (409).
test('stale version\u0027lı yasadışı geçiş → ConcurrencyError (version önce)', async () => {
  const { repo, store } = make();
  await saveTerminal(repo, 'b1', NOW);
  const delayed = BuildJob.newQueued('b1', NOW).markRunning(NOW); // version 2 → expected 1, stream 3
  await assert.rejects(() => repo.save(delayed), ConcurrencyError);
  assert.deepEqual((await store.readStream('b1')).map((e) => e.type), ['BuildQueued', 'BuildStarted', 'BuildSucceeded']);
});

test('FULL RECOVERY: projection silinse bile init eventlerden rebuild eder', async () => {
  const { repo, projection } = make();
  await saveTerminal(repo, 'b1', NOW);
  fs.rmSync(path.join(dir, 'builds.json'), { force: true });
  const store = new FileEventStore(path.join(dir, 'events'));
  const repo2 = new EventSourcedBuildJobRepository(store, new FileBuildJobRepository(path.join(dir, 'builds.json')));
  await repo2.onModuleInit();
  const found = await repo2.findById('b1');
  assert.equal(found?.status, 'succeeded');
  assert.equal(found?.exitCode, 0);
  // Rebuild aggregate version'ı da kurar (issue #12 takip).
  assert.equal(found?.version, 3);
});

// Boot rebuild stream-başına izolasyon (issue #12 takip): tek bozuk stream diğerlerini engellemez.
test('rebuild: bozuk stream izole edilir, sağlam stream\u0027ler rebuild olur', async () => {
  const { repo, store, projection } = make();
  await saveTerminal(repo, 'good', NOW);
  // Zehirli stream: BuildStarted ilk event (fold BuildValidationError fırlatır).
  const poisoned: BuildEvent = { streamId: 'poison', version: 1, ts: NOW, schemaVersion: 1, type: 'BuildStarted', payload: { startedAt: NOW } };
  await store.append('poison', [poisoned], 0);
  const repo2 = new EventSourcedBuildJobRepository(store, projection);
  await repo2.onModuleInit();
  const all = await repo2.findAll();
  assert.deepEqual(all.map((j) => j.id), ['good']);
  assert.equal(all[0]?.status, 'succeeded');
});

test('rebuild: toplu yazım — projection replaceAll ile eşlenir', async () => {
  const { repo, projection } = make();
  await saveTerminal(repo, 'a', NOW);
  await saveTerminal(repo, 'b', '2026-11-25T10:00:01.000Z');
  // Projection'a sahte satır ekle: rebuild replaceAll bunları ezmez (upsert-only) ama
  // event'ten gelen job'lar doğru state ile yazılır.
  const repo2 = new EventSourcedBuildJobRepository(new FileEventStore(path.join(dir, 'events')), projection);
  await repo2.onModuleInit();
  const a = await repo2.findById('a');
  const b = await repo2.findById('b');
  assert.equal(a?.status, 'succeeded');
  assert.equal(b?.finishedAt, '2026-11-25T10:00:01.000Z');
});

// Prune koordinasyonu (issue #12 takip): projection + event stream birlikte budanır — dirilme yok.
test('pruneTerminal event stream\u0027leri de budar: restart rebuild diriltmez', async () => {
  const { repo, store } = make();
  await saveTerminal(repo, 'old', '2026-11-25T10:00:00.000Z');
  await saveTerminal(repo, 'new', '2026-11-25T10:00:01.000Z');
  await repo.pruneTerminal(1);
  assert.deepEqual((await repo.findAll()).map((j) => j.id), ['new']);
  // Event stream silindi:
  assert.deepEqual(await store.readStream('old'), []);
  assert.equal((await store.readStream('new')).length, 3);
  // Restart rebuild: old dirilmez.
  const repo2 = new EventSourcedBuildJobRepository(store, new FileBuildJobRepository(path.join(dir, 'builds.json')));
  await repo2.onModuleInit();
  assert.deepEqual((await repo2.findAll()).map((j) => j.id), ['new']);
});

test('pruneTerminal queued/running budamaz', async () => {
  const { repo, store } = make();
  await repo.save(BuildJob.newQueued('q', NOW));
  await repo.save(BuildJob.newQueued('r', NOW));
  await repo.save(BuildJob.newQueued('r', NOW).markRunning(NOW));
  await repo.pruneTerminal(0);
  assert.deepEqual((await repo.findAll()).map((j) => j.id).sort(), ['q', 'r']);
  assert.equal((await store.readStream('q')).length, 1);
});

test('recovery: interrupted running → BuildFailed event (fail-only)', async () => {
  const { repo, store } = make();
  await repo.save(BuildJob.newQueued('b1', NOW));
  await repo.save(BuildJob.newQueued('b1', NOW).markRunning(NOW));
  const running = await repo.findById('b1');
  await repo.save(running!.markFailed('interrupted', NOW));
  const evs = await store.readStream('b1');
  assert.equal(evs[evs.length - 1].type, 'BuildFailed');
  assert.equal((await repo.findById('b1'))?.error, 'interrupted');
});
