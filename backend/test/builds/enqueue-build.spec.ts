import 'reflect-metadata';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnqueueBuild } from '../../src/builds/application/enqueue-build';
import { BuildWorker } from '../../src/builds/application/build-worker';
import { FileBuildJobRepository } from '../../src/builds/infrastructure/file-build-job.repository';
import { BuildJob } from '../../src/builds/domain/build-job';
import { BuildQueueFullError } from '../../src/builds/domain/errors';
import { FakeBuildRunner } from './fake-build-runner';
import { BuildDispatcher } from '../../src/builds/application/ports';
import { BuildIdempotency } from '../../src/builds/application/build-idempotency';

const NOW = '2026-11-23T10:00:00.000Z';
let dir: string;
let activeWorker: BuildWorker | undefined;
afterEach(async () => {
  // Arka plan drain'i (kick) testten sonra da save yazabilir: dizin önce silinirse worker onu geri
  // oluşturuyor (Temp'te astropress-enqueue-* kalıyordu). Önce durdur — onModuleDestroy drain'i bekler.
  await activeWorker?.onModuleDestroy();
  activeWorker = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(limit: number) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-enqueue-'));
  const repo = new FileBuildJobRepository(path.join(dir, 'builds.json'));
  const worker = new BuildWorker(repo, new FakeBuildRunner(), 50);
  activeWorker = worker;
  const enqueue = new EnqueueBuild(repo, worker, limit, new BuildIdempotency(repo));
  return { repo, worker, enqueue };
}

test('queue at limit → execute throws BuildQueueFullError', async () => {
  const { repo, enqueue } = setup(2);
  await repo.save(BuildJob.newQueued('a', NOW));
  await repo.save(BuildJob.newQueued('b', NOW));
  await assert.rejects(() => enqueue.execute(), BuildQueueFullError);
});

test('below limit → execute enqueues queued job', async () => {
  const { repo, worker, enqueue } = setup(2);
  await repo.save(BuildJob.newQueued('a', NOW));
  const job = await enqueue.execute();
  await worker.drain();
  assert.equal(job.status, 'queued');
  // crypto.randomUUID (issue #12): restart/replica'da çakışmayan id formatı.
  assert.match(job.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(await repo.findById(job.id));
});

test('dispatch failure → markDispatchLost telafisi, yetim queued kalmaz (issue #12)', async () => {
  const { repo, enqueue } = setup(10);
  const failing = { dispatch: async () => { throw new Error('redis down'); } };
  Object.assign(enqueue, { dispatcher: failing });
  await assert.rejects(() => enqueue.execute(), /redis down/);
  const all = await repo.findAll();
  const lost = all.find((j) => j.id !== 'a');
  assert.ok(lost, 'mirror kaydı var');
  assert.equal(lost.status, 'failed');
  assert.match(lost.error ?? '', /dispatch-lost/);
});

test('empty queue → execute enqueues', async () => {
  const { worker, enqueue } = setup(1);
  const job = await enqueue.execute();
  await worker.drain();
  assert.equal(job.status, 'queued');
});

test('terminal jobs do not count toward queue bound', async () => {
  const { repo, worker, enqueue } = setup(1);
  await repo.save(
    BuildJob.newQueued('done', NOW).markRunning(NOW).markSucceeded({ ok: true, exitCode: 0, logTail: 'ok' }, NOW),
  );
  const job = await enqueue.execute();
  await worker.drain();
  assert.equal(job.status, 'queued');
});

test('running job does not count toward queued bound', async () => {
  const { repo, worker, enqueue } = setup(1);
  await repo.save(BuildJob.newQueued('run', NOW).markRunning(NOW));
  const job = await enqueue.execute();
  await worker.drain();
  assert.equal(job.status, 'queued');
});

test('execute dispatches job via BuildDispatcher port (seam)', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-enqueue-'));
  const repo = new FileBuildJobRepository(path.join(dir, 'builds.json'));
  const dispatched: BuildJob[] = [];
  // T1-a: ORDERING kanıtı — dispatch() ANINDA job repo'da persist edilmiş mi? (eventual persistence değil)
  let atDispatch: BuildJob | null = null;
  const fakeDispatcher: BuildDispatcher = {
    dispatch: async (j) => { dispatched.push(j); atDispatch = await repo.findById(j.id); },
  };
  const enqueue = new EnqueueBuild(repo, fakeDispatcher, 10, new BuildIdempotency(repo));
  const job = await enqueue.execute();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].id, job.id);
  assert.ok(atDispatch, 'job dispatch ANINDA repo\'da olmalı (save-önce-dispatch ordering)');
  const persisted = atDispatch as BuildJob | null;
  assert.equal(persisted!.id, job.id);
  assert.equal(persisted!.status, 'queued');
  assert.ok(await repo.findById(job.id), 'repo save dispatch-öncesi');
});

// Idempotency-Key replay (issue #13 takip): aynı anahtar aynı job, farklı anahtar yeni job.
test('aynı Idempotency-Key → aynı job (replay), duplicate enqueue yok', async () => {
  const { repo, enqueue } = setup(10);
  const first = await enqueue.execute({ idempotencyKey: 'k-1' });
  const second = await enqueue.execute({ idempotencyKey: 'k-1' });
  assert.equal(second.id, first.id);
  assert.equal((await repo.findAll()).length, 1, 'duplicate job oluşmaz');
});

test('farklı Idempotency-Key → farklı job', async () => {
  const { enqueue } = setup(10);
  const a = await enqueue.execute({ idempotencyKey: 'k-a' });
  const b = await enqueue.execute({ idempotencyKey: 'k-b' });
  assert.notEqual(a.id, b.id);
});

test('dispatch-lost → key serbest kalır, aynı key ile retry yeni job üretir', async () => {
  const { repo, worker, enqueue } = setup(10);
  const failing = { dispatch: async () => { throw new Error('redis down'); } };
  Object.assign(enqueue, { dispatcher: failing });
  await assert.rejects(() => enqueue.execute({ idempotencyKey: 'k-lost' }), /redis down/);
  const failedId = (await repo.findAll()).find((j) => j.status === 'failed')?.id;
  Object.assign(enqueue, { dispatcher: worker }); // gerçek dispatcher'a dön — retry başarılı olmalı
  const retry = await enqueue.execute({ idempotencyKey: 'k-lost' });
  assert.notEqual(retry.id, failedId);
  assert.equal(retry.status, 'queued');
});
