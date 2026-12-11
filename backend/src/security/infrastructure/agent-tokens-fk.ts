import type { Pool } from 'pg';

// agent_tokens.agent_id → agents(id) foreign key (issue #10 takip): agent kaydı silinince
// token'ları da silinir (ON DELETE CASCADE — silinmiş agent'ın token'ı kullanılamaz kalmasın).
// PostgresAgentRegistry.init ve PostgresTokenStore.init ikisi de çağırır; tablolardan biri henüz
// yoksa sessizce atlanır (boot sırasında hangisi önce çalışırsa çalışsın FK kurulmuş olur).
// İdempotent: constraint zaten varsa dokunulmaz. Dönüş: temizlenen orphan token satır sayısı.
export async function ensureAgentTokensFk(pool: Pool): Promise<number> {
  const res = await pool.query(
    'SELECT to_regclass($1) IS NOT NULL AS has_agents, to_regclass($2) IS NOT NULL AS has_tokens',
    ['agents', 'agent_tokens'],
  );
  const row = res.rows[0] as { has_agents: boolean; has_tokens: boolean } | undefined;
  if (!row?.has_agents || !row.has_tokens) return 0;

  const existing = await pool.query(
    'SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = to_regclass($2)',
    ['agent_tokens_agent_id_fkey', 'agent_tokens'],
  );
  if (existing.rows.length > 0) return 0;

  // agents kaydı kalmamış token satırları zaten kullanılamaz (resolver agent'ı bulamaz);
  // FK'nın kurulabilmesi için temizlenir.
  const orphans = await pool.query(
    'DELETE FROM agent_tokens WHERE NOT EXISTS (SELECT 1 FROM agents WHERE agents.id = agent_tokens.agent_id)',
  );
  try {
    await pool.query(
      'ALTER TABLE agent_tokens ADD CONSTRAINT agent_tokens_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE',
    );
  } catch (err) {
    // Eşzamanlı boot (iki instance aynı anda init): diğerinin eklediği constraint (42710) sorun değil.
    if ((err as NodeJS.ErrnoException)?.code !== '42710') throw err;
  }
  return orphans.rowCount ?? 0;
}
