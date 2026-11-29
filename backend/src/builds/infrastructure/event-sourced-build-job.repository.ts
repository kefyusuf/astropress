import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { BuildJob, BuildStatus, terminalIdsToRemove } from '../domain/build-job';
import { BUILD_EVENT_SCHEMA_VERSION, BuildEvent, foldBuildJob } from '../domain/build-event';
import { BuildValidationError, ConcurrencyError } from '../domain/errors';
import { BuildJobRepository, BuildProjectionRepository, EventStore, BUILD_PROJECTION, EVENT_STORE } from '../application/ports';

// Yasadışı status geçişleri (issue #12 takip): domain markX guard'larıyla aynı yasak seti.
// Gecikmiş bir yazıcı (ör. recover() job'ı failed işaretledikten sonra gecikmiş worker succeeded
// yazmaya çalışırsa) BuildValidationError ile reddedilir — stream zehirlenmez.
const LEGAL_FROM: Readonly<Record<BuildStatus, readonly (BuildStatus | null)[]>> = {
  queued: [null],
  running: ['queued'],
  succeeded: ['running'],
  failed: ['queued', 'running'], // BuildFailed (running'den) ve DispatchLost (queued'den)
};

// save'de status farkından event türet (eski→yeni). Aynı status → no-op.
// expectedVersion: stream'in yazım öncesi versiyonu; event version'ları ardışık türetilir.
function deriveEvents(current: BuildJob | null, job: BuildJob, expectedVersion: number): BuildEvent[] {
  const from = current?.status ?? null;
  if (from === job.status) return [];
  if (!LEGAL_FROM[job.status].includes(from)) {
    throw new BuildValidationError(`Yasadışı status geçişi: ${from ?? 'yok'} → ${job.status}`);
  }
  const ts = new Date().toISOString();
  const v = expectedVersion + 1;
  switch (job.status) {
    case 'queued':
      return [{ streamId: job.id, version: v, ts, schemaVersion: BUILD_EVENT_SCHEMA_VERSION, type: 'BuildQueued', payload: { createdAt: job.createdAt } }];
    case 'running':
      return [{ streamId: job.id, version: v, ts, schemaVersion: BUILD_EVENT_SCHEMA_VERSION, type: 'BuildStarted', payload: { startedAt: job.startedAt! } }];
    case 'succeeded':
      return [{ streamId: job.id, version: v, ts, schemaVersion: BUILD_EVENT_SCHEMA_VERSION, type: 'BuildSucceeded', payload: { finishedAt: job.finishedAt!, exitCode: job.exitCode!, logTail: job.logTail ?? '' } }];
    case 'failed':
      if (from === 'queued') return [{ streamId: job.id, version: v, ts, schemaVersion: BUILD_EVENT_SCHEMA_VERSION, type: 'DispatchLost', payload: { finishedAt: job.finishedAt! } }];
      return [{ streamId: job.id, version: v, ts, schemaVersion: BUILD_EVENT_SCHEMA_VERSION, type: 'BuildFailed', payload: { finishedAt: job.finishedAt!, error: job.error ?? 'build failed', exitCode: job.exitCode, logTail: job.logTail } }];
  }
}

@Injectable()
export class EventSourcedBuildJobRepository implements BuildJobRepository, OnModuleInit {
  private readonly logger = new Logger(EventSourcedBuildJobRepository.name);

  constructor(
    @Inject(EVENT_STORE) private readonly store: EventStore,
    @Inject(BUILD_PROJECTION) private readonly projection: BuildProjectionRepository,
  ) {}

  // Full recovery: event'lerden projection'ı sıfırdan rebuild. Stream-başına hata izolasyonu:
  // tek bozuk stream tüm rebuild'i durdurmaz (issue #12 takip). Projection'ı TEK toplu yazımla
  // eşler (replaceAll upsert-only) — stream başına full-file rewrite O(N²) zinciri yok.
  async onModuleInit(): Promise<void> {
    try {
      const events = await this.store.readAll();
      const byStream = new Map<string, BuildEvent[]>();
      for (const e of events) {
        const arr = byStream.get(e.streamId) ?? [];
        arr.push(e);
        byStream.set(e.streamId, arr);
      }
      const jobs: BuildJob[] = [];
      for (const [streamId, evs] of byStream) {
        try {
          const job = foldBuildJob(evs.sort((a, b) => a.version - b.version));
          if (job) jobs.push(job);
        } catch (err) {
          this.logger.warn(`stream ${streamId} fold hatası, atlandı: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await this.projection.replaceAll(jobs);
    } catch (err) {
      this.logger.warn(`event store projection rebuild başarısız, devam ediliyor: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Gerçek OCC (issue #12 takip): caller'ın gördüğü versiyonla stream'in mevcut versiyonu
  // uyuşmalı. expectedVersion açık verilmezse aggregate version'ından türetilir (version - 1;
  // uncommitted geçiş event'i hariç). Stale yazıcı ConcurrencyError alır, event ekleyemez.
  // Aynı-status save no-op'tur: event üretilmez, projection tazelenir; ancak caller açıkça
  // expectedVersion verdiyse stale-snapshot iddiası yine doğrulanır.
  async save(job: BuildJob, expectedVersion?: number): Promise<void> {
    const events = await this.store.readStream(job.id);
    const current = foldBuildJob(events);
    const from = current?.status ?? null;
    if (from === job.status) {
      if (expectedVersion !== undefined && expectedVersion !== events.length) {
        throw new ConcurrencyError(job.id, expectedVersion, events.length);
      }
      await this.projection.save(job);
      return;
    }
    const expected = expectedVersion ?? (job.version !== undefined ? job.version - 1 : events.length);
    if (expected !== events.length) throw new ConcurrencyError(job.id, expected, events.length);
    const newEvents = deriveEvents(current, job, expected);
    await this.store.append(job.id, newEvents, expected);
    await this.projection.save(job);
  }

  async findById(id: string): Promise<BuildJob | null> { return this.projection.findById(id); }
  async findAll(): Promise<BuildJob[]> { return this.projection.findAll(); }

  // Retention koordinasyonu (issue #12 takip): projection + event stream BİRLİKTE budanır.
  // Stream silinmeden projection'dan yalnız satır silinirse restart rebuild'i job'ı diriltir.
  async pruneTerminal(keep: number): Promise<void> {
    const remove = terminalIdsToRemove(await this.projection.findAll(), keep);
    if (remove.length === 0) return;
    await this.store.deleteStreams(remove);
    await this.projection.deleteAll(remove);
  }
}
