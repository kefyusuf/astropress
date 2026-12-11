import fs from 'node:fs';
import { Pool } from 'pg';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Agent, Perms } from '../domain/agent';
import { UnknownAgentError } from '../domain/errors';
import { AgentRegistry } from '../application/agent-registry';
import { ensureAgentTokensFk } from './agent-tokens-fk';

interface AgentRow { id: string; name: string; perms: string }

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  perms TEXT NOT NULL
)`;

// Postgres registry (Faz-4): agents.json config-as-code boot-seed (idempotent upsert, drift boot'ta düzelir);
// okumalar per-request query → multi-instance freshness (cache yok). PostgresSiteRepository emsali.
@Injectable()
export class PostgresAgentRegistry implements AgentRegistry, OnModuleDestroy {
  private readonly logger = new Logger(PostgresAgentRegistry.name);
  private readonly pool: Pool;
  private readonly seed: Record<string, { name: string; perms: Perms }>;
  // Paylaşımlı pool (issue #13 takip): string-url = sahibi, Pool = ortak kullanım.
  private readonly ownsPool: boolean;

  constructor(urlOrPool: string | Pool, agentsFile: string) {
    this.ownsPool = typeof urlOrPool === 'string';
    if (this.ownsPool && !urlOrPool) throw new Error('DATABASE_URL tanımlı değil (ASTROPRESS_STORAGE=postgres)');
    this.pool = typeof urlOrPool === 'string' ? new Pool({ connectionString: urlOrPool }) : urlOrPool;
    this.seed = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  }

  async init(): Promise<void> {
    await this.pool.query(CREATE_TABLE);
    for (const [id, a] of Object.entries(this.seed)) {
      await this.pool.query(
        `INSERT INTO agents (id, name, perms) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, perms = EXCLUDED.perms`,
        [id, a.name, JSON.stringify(a.perms)],
      );
    }
    // agent_tokens → agents FK (issue #10 takip): token store init'inden önce çalıştıysak burada kurulur
    // (agent_tokens henüz yoksa sessizce atlanır — store init'i tekrar dener).
    const orphans = await ensureAgentTokensFk(this.pool);
    if (orphans > 0) this.logger.warn(`agent_tokens: ${orphans} orphan token (agents kaydı yok) FK öncesi temizlendi`);
  }

  async getAgent(id: string): Promise<Agent> {
    const result = await this.pool.query('SELECT id, name, perms FROM agents WHERE id = $1', [id]);
    if (!result.rows.length) throw new UnknownAgentError(id);
    return this.toAgent(result.rows[0] as AgentRow);
  }

  async listAgents(): Promise<Agent[]> {
    const result = await this.pool.query('SELECT id, name, perms FROM agents');
    return result.rows.map((r: AgentRow) => this.toAgent(r));
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  onModuleDestroy(): void {
    void this.close();
  }

  private toAgent(row: AgentRow): Agent {
    return { id: row.id, name: row.name, perms: JSON.parse(row.perms) as Perms };
  }
}