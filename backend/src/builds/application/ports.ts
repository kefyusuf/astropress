import { BuildJob, BuildResult } from '../domain/build-job';
import { BuildEvent } from '../domain/build-event';

export const BUILD_JOB_REPOSITORY = Symbol('BUILD_JOB_REPOSITORY');
export const BUILD_RUNNER = Symbol('BUILD_RUNNER');

export interface BuildRunner {
  run(jobId: string): Promise<BuildResult>;
}

// Single-flight varsayımı (M3): file mode BuildWorker.drain'in race-freedom'ı file adapter'ın SENKRON
// read/write body'lerine bağlıdır (run-to-completion → lost-wakeup yok). E'de async engine (BullMQ)
// BuildDispatcher port + BullMQ Worker'ın kendi concurrency control'ü ile ayrı ele alınır; file mode
// drain sync-varsayımı korunur. Adapter swap'ında file drain değişmez, bullmq processor parity-guard'lı.
export interface BuildJobRepository {
  // expectedVersion (issue #12 takip): caller'ın gördüğü stream versiyonu (aggregate version - 1);
  // yalnız event-sürücü adapter'lar anlamlar. Atlanırsa adapter kendi kuralını uygular
  // (file: tek-proses tek-flight → yoksay; event-sourced: aggregate version'dan türetilir).
  save(job: BuildJob, expectedVersion?: number): Promise<void>;
  findById(id: string): Promise<BuildJob | null>;
  findAll(): Promise<BuildJob[]>;
  pruneTerminal(keep: number): Promise<void>;
}

export const BUILD_PROJECTION = Symbol('BUILD_PROJECTION');

// Read-model projection arka ucu (issue #12 takip): EventSourcedBuildJobRepository'nin
// findById/findAll/pruneTerminal'ini sürer — PG modunda paylaşımlı DB (split-brain yok),
// file modunda builds.json. save/deleteAll/replaceAll yalnızca koordinatör tarafından
// çağrılır; application katmanı yalnız BuildJobRepository port'unu görür.
export interface BuildProjectionRepository extends BuildJobRepository {
  // Boot rebuild: projection'ı verilen job'larla tek toplu yazımla eşler (upsert-only,
  // delete-missing yok → replika yarışı güvenli). O(N²) mirror.save zincirinin yerine.
  replaceAll(jobs: BuildJob[]): Promise<void>;
  // Prune koordinasyonu: projection satırlarını sil (event stream'lerini koordinatör
  // EventStore.deleteStreams ile siler — restart'ta dirilme yok).
  deleteAll(ids: string[]): Promise<void>;
}

export const BUILD_DISPATCHER = Symbol('BUILD_DISPATCHER');

// Engine seam (E): orchestration dispatch'i soyutlar. file adapter BuildWorker.kick (sync drain),
// bullmq adapter queue.add (durable). EnqueueBuild concrete worker yerine bu port'a bağlanır.
export interface BuildDispatcher {
  dispatch(job: BuildJob): Promise<void>;
}

export const EVENT_STORE = Symbol('EVENT_STORE');

// Optimistic concurrency: actual stream version !== expectedVersion → ConcurrencyError.
// expectedVersion = stream'deki mevcut event sayısı (yeni stream = 0). Batch atomik.
// append ayrıca batch içi ardışık version + streamId doğrular (issue #12 takip).
// deleteStreams (issue #12 takip): retention koordinasyonu — budanan terminal job'ların
// event stream'leri silinir, restart rebuild'i job'ları diriltemez.
export interface EventStore {
  append(streamId: string, events: BuildEvent[], expectedVersion: number): Promise<void>;
  readStream(streamId: string): Promise<BuildEvent[]>;
  readAll(): Promise<BuildEvent[]>;
  deleteStreams(streamIds: string[]): Promise<void>;
}

// Eşzamanlı build sayısı (file N-pool + BullMQ concurrency). default 1 → serial parity.
export const BUILD_CONCURRENCY = Symbol('BUILD_CONCURRENCY');