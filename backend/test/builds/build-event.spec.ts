import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldBuildJob, BuildEvent, BUILD_EVENT_SCHEMA_VERSION } from '../../src/builds/domain/build-event';
import { BuildValidationError } from '../../src/builds/domain/errors';

const NOW = '2026-11-25T10:00:00.000Z';
// schemaVersion parametresi: verilmemişse alan KOYULMAZ (legacy event simülasyonu); verildiyse set edilir.
const ev = (version: number, type: BuildEvent['type'], payload: any, schemaVersion?: number): BuildEvent =>
  ({ streamId: 'b1', version, ts: NOW, ...(schemaVersion === undefined ? {} : { schemaVersion }), type, payload } as BuildEvent);

test('fold boş → null', () => {
  assert.equal(foldBuildJob([]), null);
});

test('fold queued → running → succeeded', () => {
  const job = foldBuildJob([
    ev(1, 'BuildQueued', { createdAt: NOW }),
    ev(2, 'BuildStarted', { startedAt: NOW }),
    ev(3, 'BuildSucceeded', { finishedAt: NOW, exitCode: 0, logTail: 'ok' }),
  ])!;
  assert.equal(job.status, 'succeeded');
  assert.equal(job.exitCode, 0);
  assert.equal(job.logTail, 'ok');
  // Aggregate version: uygulanan event sayısı (issue #12 takip).
  assert.equal(job.version, 3);
});

test('fold queued → DispatchLost → failed (dispatch-lost)', () => {
  const job = foldBuildJob([
    ev(1, 'BuildQueued', { createdAt: NOW }),
    ev(2, 'DispatchLost', { finishedAt: NOW }),
  ])!;
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'dispatch-lost');
  assert.equal(job.version, 2);
});

test('fold running → BuildFailed (interrupted)', () => {
  const job = foldBuildJob([
    ev(1, 'BuildQueued', { createdAt: NOW }),
    ev(2, 'BuildStarted', { startedAt: NOW }),
    ev(3, 'BuildFailed', { finishedAt: NOW, error: 'interrupted' }),
  ])!;
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'interrupted');
});

test('fold yasadışı geçiş → BuildValidationError', () => {
  assert.throws(() => foldBuildJob([
    ev(1, 'BuildQueued', { createdAt: NOW }),
    ev(2, 'BuildSucceeded', { finishedAt: NOW, exitCode: 0, logTail: 'ok' }),
  ]), BuildValidationError);
});

// schemaVersion (issue #12 takip): okuma-lax (legacy eksik alan → 1), yazma-katı (bilinmeyen sürüm reddi).
test('fold legacy event (schemaVersion alanı yok) → kabul edilir', () => {
  const job = foldBuildJob([
    ev(1, 'BuildQueued', { createdAt: NOW }, undefined),
    ev(2, 'BuildStarted', { startedAt: NOW }, undefined),
  ])!;
  assert.equal(job.status, 'running');
  assert.equal(job.version, 2);
});

test('fold bilinmeyen schemaVersion → BuildValidationError', () => {
  assert.throws(() => foldBuildJob([
    ev(1, 'BuildQueued', { createdAt: NOW }, BUILD_EVENT_SCHEMA_VERSION),
    ev(2, 'BuildStarted', { startedAt: NOW }, BUILD_EVENT_SCHEMA_VERSION + 1),
  ]), BuildValidationError);
});

// job! yerine tanı: boş aggregate üstüne ilk event BuildQueued değilse reddedilir (issue #12 takip).
test('fold ilk event BuildStarted (boş aggregate) → BuildValidationError', () => {
  assert.throws(() => foldBuildJob([
    ev(1, 'BuildStarted', { startedAt: NOW }),
  ]), BuildValidationError);
});

test('fold ilk event BuildSucceeded (boş aggregate) → BuildValidationError', () => {
  assert.throws(() => foldBuildJob([
    ev(1, 'BuildSucceeded', { finishedAt: NOW, exitCode: 0, logTail: 'ok' }),
  ]), BuildValidationError);
});
