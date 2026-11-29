import { BuildJob } from './build-job';
import { BuildValidationError } from './errors';

// Event zarfı sürümü (issue #12 takip). Fold bilinmeyen sürümü reddeder; legacy kayıtlarda
// eksik alan 1 kabul edilir (okuma-lax, yazma-katı — her yeni event bu sabit taşır).
export const BUILD_EVENT_SCHEMA_VERSION = 1;

export type BuildEvent =
  | { streamId: string; version: number; ts: string; schemaVersion: number; type: 'BuildQueued'; payload: { createdAt: string } }
  | { streamId: string; version: number; ts: string; schemaVersion: number; type: 'BuildStarted'; payload: { startedAt: string } }
  | { streamId: string; version: number; ts: string; schemaVersion: number; type: 'BuildSucceeded'; payload: { finishedAt: string; exitCode: number; logTail: string } }
  | { streamId: string; version: number; ts: string; schemaVersion: number; type: 'BuildFailed'; payload: { finishedAt: string; error: string; exitCode?: number; logTail?: string } }
  | { streamId: string; version: number; ts: string; schemaVersion: number; type: 'DispatchLost'; payload: { finishedAt: string } };

// Event dizisinden aggregate reconstruct (tek fold: save + recovery rebuild ortak).
// Yasadışı geçiş domain markX guard'ından BuildValidationError fırlatır; job'sız gelen event
// (BuildStarted ilk event gibi) veya bilinmeyen schemaVersion da BuildValidationError —
// zehirli stream sessizce değil, tanı sistemiyle reddedilir (issue #12 takip).
export function foldBuildJob(events: BuildEvent[]): BuildJob | null {
  let job: BuildJob | null = null;
  for (const e of events) {
    if ((e.schemaVersion ?? BUILD_EVENT_SCHEMA_VERSION) !== BUILD_EVENT_SCHEMA_VERSION) {
      throw new BuildValidationError(`Desteklenmeyen event schemaVersion: ${e.schemaVersion} (beklenen: ${BUILD_EVENT_SCHEMA_VERSION})`);
    }
    switch (e.type) {
      case 'BuildQueued':
        job = BuildJob.newQueued(e.streamId, e.payload.createdAt);
        break;
      case 'BuildStarted':
      case 'BuildSucceeded':
      case 'BuildFailed':
      case 'DispatchLost':
        if (!job) throw new BuildValidationError(`Yasadışı ilk event: ${e.type} (boş aggregate üstünde)`);
        job = applyTransition(job, e);
        break;
    }
  }
  return job;
}

function applyTransition(job: BuildJob, e: Extract<BuildEvent, { type: 'BuildStarted' | 'BuildSucceeded' | 'BuildFailed' | 'DispatchLost' }>): BuildJob {
  switch (e.type) {
    case 'BuildStarted':
      return job.markRunning(e.payload.startedAt);
    case 'BuildSucceeded':
      return job.markSucceeded({ ok: true, exitCode: e.payload.exitCode, logTail: e.payload.logTail }, e.payload.finishedAt);
    case 'BuildFailed':
      return job.markFailed(e.payload.error, e.payload.finishedAt, e.payload.exitCode, e.payload.logTail);
    case 'DispatchLost':
      return job.markDispatchLost(e.payload.finishedAt);
  }
}
