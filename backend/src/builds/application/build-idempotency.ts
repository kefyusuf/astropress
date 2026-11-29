import { Inject, Injectable } from '@nestjs/common';
import { BuildJob } from '../domain/build-job';
import { BUILD_JOB_REPOSITORY, BuildJobRepository } from './ports';

export const BUILD_IDEMPOTENCY = Symbol('BUILD_IDEMPOTENCY');

const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 dk
const MAX_ENTRIES = 1000;

// Idempotency-Key → jobId TTL cache (issue #13 takip): aynı anahtarla tekrar POST aynı job'ı
// döner, duplicate build oluşmaz. In-memory: tek instance'ta doğru; multi-replica'da aynı
// anahtar farklı replikaya düşerse yeni job oluşur (kabul — dokümante sınır).
@Injectable()
export class BuildIdempotency {
  private readonly entries = new Map<string, { jobId: string; expiresAt: number }>();

  constructor(@Inject(BUILD_JOB_REPOSITORY) private readonly repo: BuildJobRepository) {}

  async find(key: string): Promise<BuildJob | null> {
    if (!key) return null;
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    // Projection'dan TAZE okuma: cached jobId'nin güncel durumu (running→terminal) döner.
    return this.repo.findById(hit.jobId);
  }

  async remember(key: string, job: BuildJob): Promise<void> {
    if (!key) return;
    this.entries.set(key, { jobId: job.id, expiresAt: Date.now() + DEFAULT_TTL_MS });
    this.evict();
  }

  // Dispatch-lost telafisi (issue #12): başarısız ilk deneme key'i serbest bırakır —
  // istemcinin aynı anahtarla yeniden denemesi yeni bir job üretir.
  async forget(key: string): Promise<void> {
    if (!key) return;
    this.entries.delete(key);
  }

  // Bound cache: en eski girişleri at (Map insertion order FIFO).
  private evict(): void {
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
