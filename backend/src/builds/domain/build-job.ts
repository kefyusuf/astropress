import { BuildValidationError } from './errors';

export type BuildStatus = 'queued' | 'running' | 'succeeded' | 'failed';

// Domain value object: build çalıştırmanın sonucu (application buna bağımlı, tersi değil).
export interface BuildResult {
  ok: boolean;
  exitCode: number;     // spawn fail/timeout: -1
  logTail: string;      // stdout+stderr son ~8 satır
  error?: string;       // spawn fail/timeout mesajı
}

export interface BuildJobProps {
  id: string;
  status: BuildStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number;
  logTail?: string;
  error?: string;
  // Aggregate versiyonu (issue #12 takip): bu state'e uygulanan event sayısı. newQueued → 1,
  // her domain geçişi +1; fold N event üretince N. Event-sourced repo gerçek OCC'de
  // expectedVersion = version - 1 türetir (uncommitted geçiş event'i hariç).
  version?: number;
}

const STATUSES: readonly BuildStatus[] = ['queued', 'running', 'succeeded', 'failed'];

export class BuildJob {
  readonly id: string;
  readonly status: BuildStatus;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly exitCode?: number;
  readonly logTail?: string;
  readonly error?: string;
  readonly version?: number;

  private constructor(props: BuildJobProps) {
    this.id = props.id;
    this.status = props.status;
    this.createdAt = props.createdAt;
    this.startedAt = props.startedAt;
    this.finishedAt = props.finishedAt;
    this.exitCode = props.exitCode;
    this.logTail = props.logTail;
    this.error = props.error;
    this.version = props.version;
  }

  static create(props: BuildJobProps): BuildJob {
    // typeof guard'ları: coerce geçişi + 500 TypeError yerine 400 BuildValidationError (issue #10).
    if (typeof props?.id !== 'string' || !props.id.trim() || props.id.length > 128) {
      throw new BuildValidationError('Build job id boş olamaz (string, ≤128)');
    }
    if (!STATUSES.includes(props.status)) {
      throw new BuildValidationError(`Geçersiz status: ${String(props?.status)}`);
    }
    if (typeof props?.createdAt !== 'string' || Number.isNaN(Date.parse(props.createdAt))) {
      throw new BuildValidationError(`Geçersiz createdAt: ${String(props?.createdAt)}`);
    }
    if (props.status === 'running' && !props.startedAt) {
      throw new BuildValidationError('running job startedAt gerektirir');
    }
    if ((props.status === 'succeeded' || props.status === 'failed') && !props.finishedAt) {
      throw new BuildValidationError('terminal job finishedAt gerektirir');
    }
    if (props.startedAt !== undefined && (typeof props.startedAt !== 'string' || Number.isNaN(Date.parse(props.startedAt)))) {
      throw new BuildValidationError(`Geçersiz startedAt: ${String(props.startedAt)}`);
    }
    if (props.finishedAt !== undefined && (typeof props.finishedAt !== 'string' || Number.isNaN(Date.parse(props.finishedAt)))) {
      throw new BuildValidationError(`Geçersiz finishedAt: ${String(props.finishedAt)}`);
    }
    if (props.exitCode !== undefined && typeof props.exitCode !== 'number') {
      throw new BuildValidationError(`Geçersiz exitCode: ${props.exitCode}`);
    }
    if (props.version !== undefined && (!Number.isInteger(props.version) || props.version < 0)) {
      throw new BuildValidationError(`Geçersiz version: ${props.version} (pozitif tam sayı)`);
    }
    return new BuildJob(props);
  }

  static newQueued(id: string, now: string): BuildJob {
    return BuildJob.create({ id, status: 'queued', createdAt: now, version: 1 });
  }

  markRunning(now: string): BuildJob {
    if (this.status !== 'queued') {
      throw new BuildValidationError(`markRunning yalnız queued'den çağrılır: ${this.status}`);
    }
    return BuildJob.create({ ...this.toProps(), status: 'running', startedAt: now, version: nextVersion(this.version) });
  }

  markSucceeded(result: BuildResult, now: string): BuildJob {
    if (this.status !== 'running') {
      throw new BuildValidationError(`markSucceeded yalnız running'den çağrılır: ${this.status}`);
    }
    return BuildJob.create({
      ...this.toProps(),
      status: 'succeeded',
      finishedAt: now,
      exitCode: result.exitCode,
      logTail: result.logTail,
      version: nextVersion(this.version),
    });
  }

  markFailed(error: string, now: string, exitCode?: number, logTail?: string): BuildJob {
    if (this.status !== 'running') {
      throw new BuildValidationError(`markFailed yalnız running'den çağrılır: ${this.status}`);
    }
    return BuildJob.create({
      ...this.toProps(),
      status: 'failed',
      finishedAt: now,
      error,
      exitCode,
      logTail,
      version: nextVersion(this.version),
    });
  }

  markDispatchLost(now: string): BuildJob {
    if (this.status !== 'queued') {
      throw new BuildValidationError(`markDispatchLost yalnız queued'den çağrılır: ${this.status}`);
    }
    return BuildJob.create({ ...this.toProps(), status: 'failed', finishedAt: now, error: 'dispatch-lost', version: nextVersion(this.version) });
  }

  toProps(): BuildJobProps {
    return {
      id: this.id,
      status: this.status,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      exitCode: this.exitCode,
      logTail: this.logTail,
      error: this.error,
      version: this.version,
    };
  }
}

// Geçiş versiyonu: versionsuz aggregate (legacy builds.json / test fake'i) üzerinde geçiş
// versiyon üretmez — event-sourced repo böyle job'ları stream uzunluğundan sürer.
function nextVersion(version: number | undefined): number | undefined {
  return version !== undefined ? version + 1 : undefined;
}

// D2 retention yardımcı (issue #12 takip): terminal job'ların en eski (finishedAt) keep ötesi id'leri.
// queued/running ASLA budanmaz. Projection adapter'ları ve event-sourced prune koordinatörü ortak kullanır.
export function terminalIdsToRemove(jobs: BuildJob[], keep: number): string[] {
  const terminal = jobs.filter((j) => j.status === 'succeeded' || j.status === 'failed');
  if (terminal.length <= keep) return [];
  const oldestFirst = terminal.sort((a, b) => (a.finishedAt ?? '').localeCompare(b.finishedAt ?? ''));
  return oldestFirst.slice(0, terminal.length - keep).map((j) => j.id);
}