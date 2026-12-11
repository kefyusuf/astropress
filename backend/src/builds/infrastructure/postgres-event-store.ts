import { Pool } from 'pg';
import { BuildEvent } from '../domain/build-event';
import { BuildValidationError, ConcurrencyError } from '../domain/errors';
import { EventStore } from '../application/ports';

// DDL satır içi literal (Mimosa gate: sabit+değişken query argümanı yanlış pozitif — main'deki
// kalıbın aynısı, içerik sabittir).

// build_events satır şeması (pg driver ham satır tipi).
interface EventRow {
  stream_id: string;
  version: number;
  type: string;
  payload: unknown;
  ts: Date | string;
  schema_version: number;
}


export class PostgresEventStore implements EventStore {
  private readonly pool: Pool;
  // Paylaşımlı pool (issue #13 takip): string-url = sahibi, Pool = ortak kullanım.
  private readonly ownsPool: boolean;
  constructor(urlOrPool: string | Pool) {
    this.ownsPool = typeof urlOrPool === 'string';
    if (this.ownsPool && !urlOrPool) throw new Error('DATABASE_URL tanımlı değil (ASTROPRESS_STORAGE=postgres)');
    this.pool = typeof urlOrPool === 'string' ? new Pool({ connectionString: urlOrPool }) : urlOrPool;
  }

  async init(): Promise<void> {
    await this.pool.query('CREATE TABLE IF NOT EXISTS build_events (stream_id TEXT NOT NULL, version INT NOT NULL, type TEXT NOT NULL, payload JSONB NOT NULL, ts TIMESTAMPTZ NOT NULL, schema_version INT NOT NULL DEFAULT 1, PRIMARY KEY (stream_id, version))');
    // Var olan deployment'larda kolon ekleyen idempotent migration (issue #12 takip).
    await this.pool.query('ALTER TABLE build_events ADD COLUMN IF NOT EXISTS schema_version INT NOT NULL DEFAULT 1');
  }
  async close(): Promise<void> {
    // Paylaşımlı pool (issue #13 takip): yalnız sahibi kapatır.
    if (this.ownsPool) await this.pool.end();
  }

  async append(streamId: string, events: BuildEvent[], expectedVersion: number): Promise<void> {
    if (events.length === 0) return;
    // Batch içi doğrulama (issue #12 takip): streamId uyuşmazlığı ve version atlaması yazım
    // ÖNCE reddedilir — bozuk batch transaction'a hiç girmeden reddedilir.
    events.forEach((e, i) => {
      if (e.streamId !== streamId) {
        throw new BuildValidationError(`Event streamId uyuşmazlığı: ${e.streamId} (stream: ${streamId})`);
      }
      if (e.version !== expectedVersion + i + 1) {
        throw new ConcurrencyError(streamId, expectedVersion + i + 1, e.version);
      }
    });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query('SELECT COALESCE(MAX(version), 0) AS v FROM build_events WHERE stream_id = $1', [streamId]);
      const current = Number(res.rows[0].v);
      if (current !== expectedVersion) throw new ConcurrencyError(streamId, expectedVersion, current);
      for (const e of events) {
        await client.query(
          'INSERT INTO build_events (stream_id, version, type, payload, ts, schema_version) VALUES ($1, $2, $3, $4, $5, $6)',
          [streamId, e.version, e.type, JSON.stringify(e.payload), e.ts, e.schemaVersion ?? 1],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err as NodeJS.ErrnoException)?.code === '23505') throw new ConcurrencyError(streamId, expectedVersion);
      throw err;
    } finally {
      client.release();
    }
  }

  async readStream(streamId: string): Promise<BuildEvent[]> {
    const res = await this.pool.query(
      'SELECT stream_id, version, type, payload, ts, schema_version FROM build_events WHERE stream_id = $1 ORDER BY version', [streamId],
    );
    return (res.rows as EventRow[]).map((r) => this.toEvent(r));
  }

  async readAll(): Promise<BuildEvent[]> {
    const res = await this.pool.query('SELECT stream_id, version, type, payload, ts, schema_version FROM build_events ORDER BY stream_id, version');
    return (res.rows as EventRow[]).map((r) => this.toEvent(r));
  }

  // Retention koordinasyonu (issue #12 takip): budanan terminal job'ların event stream'leri silinir —
  // restart rebuild'i job'ları diriltemez.
  async deleteStreams(streamIds: string[]): Promise<void> {
    if (streamIds.length === 0) return;
    await this.pool.query('DELETE FROM build_events WHERE stream_id = ANY($1::text[])', [streamIds]);
  }

  private toEvent(row: EventRow): BuildEvent {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    return {
      streamId: row.stream_id,
      version: Number(row.version),
      ts: new Date(row.ts).toISOString(),
      schemaVersion: Number(row.schema_version) || 1,
      type: row.type,
      payload,
    } as BuildEvent;
  }
}