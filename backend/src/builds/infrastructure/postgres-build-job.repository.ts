import { Pool } from 'pg';
import { Injectable } from '@nestjs/common';
import { BuildJob, BuildJobProps, BuildStatus, terminalIdsToRemove } from '../domain/build-job';
import { BuildProjectionRepository } from '../application/ports';

// PG projection read-model (issue #12 takip): PG storage modunda EventSourcedBuildJobRepository'nin
// read/prune arka ucu. builds.json mirror'ının yerini alır — job read-model paylaşımlı DB'de
// tutulur, multi-replica split-brain yoktur. OCC koordinasyonu event-sourced repo'dadır; bu
// adapter append sonrası upsert yazar. Pool: paylaşımlı (issue #13 takip) veya test/script'te url.

const CHUNK_SIZE = 500; // 65535 PG param limiti / 9 kolon → güvenli üst sınır

// build_jobs satır şeması (pg driver ham satır tipi).
interface JobRow {
  id: string;
  status: string;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  exit_code: number | null;
  log_tail: string | null;
  error: string | null;
  version: number;
}

@Injectable()
export class PostgresBuildJobRepository implements BuildProjectionRepository {
  private readonly pool: Pool;
  // Paylaşımlı pool (issue #13 takip): string-url = sahibi, Pool = ortak kullanım.
  private readonly ownsPool: boolean;
  constructor(urlOrPool: string | Pool) {
    this.ownsPool = typeof urlOrPool === 'string';
    if (this.ownsPool && !urlOrPool) throw new Error('DATABASE_URL tanımlı değil (ASTROPRESS_STORAGE=postgres)');
    this.pool = typeof urlOrPool === 'string' ? new Pool({ connectionString: urlOrPool }) : urlOrPool;
  }

  async init(): Promise<void> {
    await this.pool.query('CREATE TABLE IF NOT EXISTS build_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ, exit_code INT, log_tail TEXT, error TEXT, version INT NOT NULL DEFAULT 0)');
  }
  async close(): Promise<void> {
    // Paylaşımlı pool (issue #13 takip): yalnız sahibi kapatır.
    if (this.ownsPool) await this.pool.end();
  }

  async save(job: BuildJob): Promise<void> {
    await this.pool.query(
      'INSERT INTO build_jobs (id, status, created_at, started_at, finished_at, exit_code, log_tail, error, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, started_at = EXCLUDED.started_at, finished_at = EXCLUDED.finished_at, exit_code = EXCLUDED.exit_code, log_tail = EXCLUDED.log_tail, error = EXCLUDED.error, version = EXCLUDED.version',
      [
        job.id,
        job.status,
        job.createdAt,
        job.startedAt ?? null,
        job.finishedAt ?? null,
        job.exitCode ?? null,
        job.logTail ?? null,
        job.error ?? null,
        job.version ?? 0,
      ],
    );
  }

  async findById(id: string): Promise<BuildJob | null> {
    const res = await this.pool.query('SELECT id, status, created_at, started_at, finished_at, exit_code, log_tail, error, version FROM build_jobs WHERE id = $1', [id]);
    return res.rows.length === 0 ? null : BuildJob.create(this.toProps(res.rows[0] as JobRow));
  }

  async findAll(): Promise<BuildJob[]> {
    const res = await this.pool.query('SELECT id, status, created_at, started_at, finished_at, exit_code, log_tail, error, version FROM build_jobs ORDER BY created_at');
    return (res.rows as JobRow[]).map((r) => BuildJob.create(this.toProps(r)));
  }

  // Boot rebuild (issue #12 takip): tek toplu yazım — transaction içinde chunk'lı upsert.
  // Upsert-only (delete-missing yok): replika yarışında canlı instance'ın taze satırları kaybolmaz.
  async replaceAll(jobs: BuildJob[]): Promise<void> {
    if (jobs.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < jobs.length; i += CHUNK_SIZE) {
        for (const job of jobs.slice(i, i + CHUNK_SIZE)) {
          await client.query(
            'INSERT INTO build_jobs (id, status, created_at, started_at, finished_at, exit_code, log_tail, error, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, started_at = EXCLUDED.started_at, finished_at = EXCLUDED.finished_at, exit_code = EXCLUDED.exit_code, log_tail = EXCLUDED.log_tail, error = EXCLUDED.error, version = EXCLUDED.version',
            [
              job.id,
              job.status,
              job.createdAt,
              job.startedAt ?? null,
              job.finishedAt ?? null,
              job.exitCode ?? null,
              job.logTail ?? null,
              job.error ?? null,
              job.version ?? 0,
            ],
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Prune koordinasyonu (issue #12 takip): verilen id'lerin projection satırları silinir.
  async deleteAll(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.pool.query('DELETE FROM build_jobs WHERE id = ANY($1::text[])', [ids]);
  }

  // D2 retention: terminal job'ların en eski keep ötesini sil (event stream'leri koordinatör
  // EventStore.deleteStreams ile siler — parity: file adapter ile aynı politika).
  async pruneTerminal(keep: number): Promise<void> {
    const remove = terminalIdsToRemove(await this.findAll(), keep);
    if (remove.length === 0) return;
    await this.deleteAll(remove);
  }

  private toProps(row: JobRow): BuildJobProps {
    return {
      id: row.id,
      status: row.status as BuildStatus,
      createdAt: new Date(row.created_at).toISOString(),
      ...(row.started_at ? { startedAt: new Date(row.started_at).toISOString() } : {}),
      ...(row.finished_at ? { finishedAt: new Date(row.finished_at).toISOString() } : {}),
      ...(row.exit_code !== null && row.exit_code !== undefined ? { exitCode: Number(row.exit_code) } : {}),
      ...(row.log_tail ? { logTail: String(row.log_tail) } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
      version: Number(row.version) || 0,
    };
  }
}
