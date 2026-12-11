import { Pool } from 'pg';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { MintOptions, TokenStore } from '../application/token-store';
import { ensureAgentTokensFk } from './agent-tokens-fk';

// Postgres token store v2 (issue #10 takip): file store ile parite — expires_at / revoked_at,
// revoke ve agent_tokens.agent_id → agents(id) ON DELETE CASCADE. Runtime authoritative (seed YOK).
// Tek aktif token/agent: agent_id PK = rotate=replace. Hash index lookup (high-entropy sha256 —
// timing-safe karşılaştırma gerekmez, file adapter'da korunır). Süre kontrolü DB saatiyle (now()).
@Injectable()
export class PostgresTokenStore implements TokenStore, OnModuleDestroy {
  private readonly logger = new Logger(PostgresTokenStore.name);
  private readonly pool: Pool;
  // Paylaşımlı pool (issue #13 takip): string-url = sahibi, Pool = ortak kullanım.
  private readonly ownsPool: boolean;

  constructor(urlOrPool: string | Pool) {
    this.ownsPool = typeof urlOrPool === 'string';
    if (this.ownsPool && !urlOrPool) throw new Error('DATABASE_URL tanımlı değil (ASTROPRESS_STORAGE=postgres)');
    this.pool = typeof urlOrPool === 'string' ? new Pool({ connectionString: urlOrPool }) : urlOrPool;
  }

  // Şema init (idempotent): v1 tablosu (yalnız agent_id + token_hash) varsa kolonlar eklenir.
  // FK yalnız agents tablosu da mevcutsa kurulur — agent registry init'i aynı kurulumu dener.
  async init(): Promise<void> {
    await this.pool.query('CREATE TABLE IF NOT EXISTS agent_tokens (agent_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ, PRIMARY KEY (agent_id))');
    await this.pool.query('ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ');
    await this.pool.query('ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ');
    const orphans = await ensureAgentTokensFk(this.pool);
    if (orphans > 0) this.logger.warn(`agent_tokens: ${orphans} orphan token (agents kaydı yok) FK öncesi temizlendi`);
  }

  // Yalnız iptal edilmemiş ve süresi dolmamış token (file adapter findAgentByHash paritesi).
  async findAgentByHash(hash: string): Promise<string | null> {
    const result = await this.pool.query(
      'SELECT agent_id FROM agent_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())',
      [hash],
    );
    return result.rows.length ? (result.rows[0] as { agent_id: string }).agent_id : null;
  }

  // rotate=replace: yeni hash + süre yazılır, iptal durumu sıfırlanır. Süre yoksa NULL (bizimsiz).
  // Agent agents tablosunda yoksa FK ihlali fırlar — MintToken use-case agent'ı önceden doğrular.
  async setHash(agentId: string, hash: string, opts?: MintOptions): Promise<void> {
    await this.pool.query(
      'INSERT INTO agent_tokens (agent_id, token_hash, expires_at, revoked_at) VALUES ($1, $2, $3, NULL) ON CONFLICT (agent_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, revoked_at = NULL',
      [agentId, hash, opts?.expiresAt ?? null],
    );
  }

  // Aktif token'ı iptal eder; iptal edilmemiş bir token vardıysa true (file adapter paritesi).
  async revoke(agentId: string): Promise<boolean> {
    const result = await this.pool.query(
      'UPDATE agent_tokens SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL',
      [agentId],
    );
    return result.rowCount === 1;
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  onModuleDestroy(): void {
    void this.close();
  }
}
