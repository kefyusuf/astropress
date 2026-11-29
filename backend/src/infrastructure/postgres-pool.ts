import { Pool } from 'pg';
import { Injectable, Logger, Module, OnApplicationShutdown } from '@nestjs/common';

export const PG_POOL = Symbol('PG_POOL');

// Paylaşımlı Postgres pool (issue #13 takip): 5 adapter'ın kendi `new Pool`'u yerine tek pool —
// bağlantı patlaması yok. Idle-client hatası unhandled 'error' event'iyle process'i düşürmemesi
// için loglanır; shutdown'da pool awaited end() edilir.
@Injectable()
export class SharedPostgresPool implements OnApplicationShutdown {
  private readonly logger = new Logger('SharedPostgresPool');
  readonly pool: Pool;

  constructor() {
    const url = process.env.DATABASE_URL || '';
    if (!url) throw new Error('DATABASE_URL tanımlı değil (ASTROPRESS_STORAGE=postgres)');
    this.pool = new Pool({ connectionString: url });
    // Idle-client / backend hataları: crash yerine log (pool kendini toparlar).
    this.pool.on('error', (err) => this.logger.error(`pg pool hatası: ${err instanceof Error ? err.message : String(err)}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end().catch((err: unknown) => this.logger.warn(`pool end başarısız: ${err instanceof Error ? err.message : String(err)}`));
  }
}

// ASTROPRESS_STORAGE axis: postgres → gerçek pool; diğer modlar → null (PG adapter'lar kurulmaz,
// factory'ler pool'u yalnız postgres dalında kullanır). Lazy değil: Pool boşta bağlanmaz.
export const pgPoolProvider = process.env.ASTROPRESS_STORAGE === 'postgres'
  ? { provide: PG_POOL, useClass: SharedPostgresPool }
  : { provide: PG_POOL, useValue: null };

@Module({
  providers: [pgPoolProvider],
  exports: [pgPoolProvider],
})
export class PostgresPoolModule {}
