import { Pool } from 'pg';
import { Injectable, Logger, Module, OnApplicationShutdown } from '@nestjs/common';

export const PG_POOL = Symbol('PG_POOL');

// Paylaşımlı Postgres pool (issue #13 takip): 5 adapter'ın kendi `new Pool`'u yerine tek pool —
// bağlantı patlaması yok. LAZY: pool, ilk `.pool` erişiminde (runtime'da postgres dalında)
// kurulur — import-time env bake'i YOK (test spec'leri env'i runtime'da set ediyor; import-time
// koşullu provider null'a bake edilip PG-mode boot'u kırmıştı). File/memory modunda hiç
// oluşturulmaz. Idle-client hatası unhandled 'error' event'iyle process'i düşürmemesi için
// loglanır; shutdown'da pool awaited end() edilir (bounded — takılı client kilitlenmesin).
@Injectable()
export class SharedPostgresPool implements OnApplicationShutdown {
  private readonly logger = new Logger('SharedPostgresPool');
  private _pool: Pool | null = null;

  get pool(): Pool {
    if (!this._pool) {
      const url = process.env.DATABASE_URL || '';
      if (!url) throw new Error('DATABASE_URL tanımlı değil (ASTROPRESS_STORAGE=postgres)');
      this._pool = new Pool({ connectionString: url });
      // Idle-client / backend hataları: crash yerine log (pool kendini toparlar).
      this._pool.on('error', (err) => this.logger.error(`pg pool hatası: ${err instanceof Error ? err.message : String(err)}`));
    }
    return this._pool;
  }

  async onApplicationShutdown(): Promise<void> {
    if (!this._pool) return;
    const pool = this._pool;
    this._pool = null;
    await Promise.race([
      pool.end().catch((err: unknown) => this.logger.warn(`pool end başarısız: ${err instanceof Error ? err.message : String(err)}`)),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  }
}

// Koşulsuz provider: holder her modda kayıtlı (token her zaman çözülür); gerçek Pool yalnız
// postgres modunda ve ilk kullanımda oluşur. Runtime mod kontrolü factory'lerdedir.
export const pgPoolProvider = { provide: PG_POOL, useClass: SharedPostgresPool };

@Module({
  providers: [pgPoolProvider],
  exports: [pgPoolProvider],
})
export class PostgresPoolModule {}
