import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { PostgresTokenStore } from '../../src/security/infrastructure/postgres-token-store';
import { hashToken } from '../../src/security/application/token-store';
import { SkipTest } from '../sites/site-repository.contract';

const url = process.env.DATABASE_URL;
const skip = url ? undefined : 'DATABASE_URL tanımlı değil — Postgres token store unit atlandı';

// Bu spec'in token yazdığı agent id'leri (FK: agent_tokens.agent_id → agents.id).
const AGENT_IDS = ['content-studio', 'reader', 'operator'];

// Şemayı sıfırdan kurar. FK yüzünden düşürme sırası önce agent_tokens. agent_tokens bilerek v1
// şemasıyla oluşturulur: init()'in migration'ı (expires_at / revoked_at / FK) gerçek v1 tablosu
// üzerinde çalışsın. Bağlantı hatası → skip; DDL hatası → test hatası (sessiz atlanmasın).
async function resetSchema(agentIds: string[]): Promise<void> {
  const p = new Pool({ connectionString: url! });
  try { await p.query('SELECT 1'); }
  catch { await p.end().catch(() => {}); throw new SkipTest('Postgres sunucusuna ulaşılamıyor'); }
  try {
    await p.query('DROP TABLE IF EXISTS agent_tokens');
    await p.query('DROP TABLE IF EXISTS agents');
    await p.query('CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, perms TEXT NOT NULL)');
    for (const id of agentIds) {
      await p.query('INSERT INTO agents (id, name, perms) VALUES ($1, $2, $3)', [id, id, '{}']);
    }
    await p.query('CREATE TABLE agent_tokens (agent_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE)');
  } finally { await p.end(); }
}

async function freshStore(): Promise<PostgresTokenStore> {
  await resetSchema(AGENT_IDS);
  const store = new PostgresTokenStore(url!);
  await store.init();
  return store;
}

async function withPool(fn: (p: Pool) => Promise<void>): Promise<void> {
  const p = new Pool({ connectionString: url! });
  try { await fn(p); } finally { await p.end(); }
}

async function withPg(t: { skip: (m: string) => void }, fn: () => Promise<void>): Promise<void> {
  try { await fn(); }
  catch (e) { if (e instanceof SkipTest) { t.skip(e.message); return; } throw e; }
}

test('setHash + findAgentByHash roundtrip → agentId', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('content-studio', hashToken('astro_secret'));
      assert.equal(await store.findAgentByHash(hashToken('astro_secret')), 'content-studio');
    } finally { await store.close(); }
  });
});

test('findAgentByHash unknown → null', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      assert.equal(await store.findAgentByHash(hashToken('astro_wrong')), null);
    } finally { await store.close(); }
  });
});

test('rotation: aynı agent ikinci setHash → yeni geçerli, eski null (rotate=replace)', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('reader', hashToken('astro_old'));
      await store.setHash('reader', hashToken('astro_new'));
      assert.equal(await store.findAgentByHash(hashToken('astro_new')), 'reader');
      assert.equal(await store.findAgentByHash(hashToken('astro_old')), null);
    } finally { await store.close(); }
  });
});

test('multi-instance: A setHash → B findAgentByHash anında görür', { skip }, async (t) => {
  await withPg(t, async () => {
    const a = await freshStore();
    try {
      await a.setHash('content-studio', hashToken('astro_shared'));
      const b = new PostgresTokenStore(url!);
      await b.init();
      try {
        assert.equal(await b.findAgentByHash(hashToken('astro_shared')), 'content-studio');
      } finally { await b.close(); }
    } finally { await a.close(); }
  });
});

test('kalıcılık: close + reopen aynı hash\'i okur', { skip }, async (t) => {
  await withPg(t, async () => {
    let store: PostgresTokenStore | null = await freshStore();
    try {
      await store.setHash('operator', hashToken('astro_persist'));
      await store.close();
      store = null;
      const reopened = new PostgresTokenStore(url!);
      await reopened.init();
      try {
        assert.equal(await reopened.findAgentByHash(hashToken('astro_persist')), 'operator');
      } finally { await reopened.close(); }
    } finally { if (store) await store.close().catch(() => {}); }
  });
});

// --- Issue #10 takip: v1 → v2 migration, token yaşam döngüsü (file store spec'i paritesi) ve FK ---

test('init migration: v1 tabloya expires_at / revoked_at + agent_tokens → agents FK (ON DELETE CASCADE), idempotent', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.init(); // ikinci init (registry + store ikisi de çağırır) hata vermez
      await withPool(async (p) => {
        const cols = await p.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'agent_tokens' ORDER BY column_name");
        assert.deepEqual(cols.rows.map((r: { column_name: string }) => r.column_name), ['agent_id', 'expires_at', 'revoked_at', 'token_hash']);
        const fk = await p.query("SELECT confdeltype FROM pg_constraint WHERE conname = 'agent_tokens_agent_id_fkey'");
        assert.equal(fk.rows.length, 1);
        assert.equal(fk.rows[0].confdeltype, 'c'); // c = ON DELETE CASCADE
      });
    } finally { await store.close(); }
  });
});

test('init migration: agents kaydı olmayan (orphan) token satırı FK öncesi temizlenir', { skip }, async (t) => {
  await withPg(t, async () => {
    await resetSchema(['content-studio']); // 'ghost' agents tablosunda yok
    await withPool(async (p) => {
      await p.query('INSERT INTO agent_tokens (agent_id, token_hash) VALUES ($1, $2), ($3, $4)', ['ghost', hashToken('astro_orphan'), 'content-studio', hashToken('astro_kept')]);
    });
    const store = new PostgresTokenStore(url!);
    await store.init();
    try {
      assert.equal(await store.findAgentByHash(hashToken('astro_kept')), 'content-studio');
      assert.equal(await store.findAgentByHash(hashToken('astro_orphan')), null);
      await withPool(async (p) => {
        const left = await p.query('SELECT agent_id FROM agent_tokens');
        assert.deepEqual(left.rows.map((r: { agent_id: string }) => r.agent_id), ['content-studio']);
      });
    } finally { await store.close(); }
  });
});

test('FK: agents kaydı olmayan agent için setHash → FK ihlali (23503)', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await assert.rejects(store.setHash('ghost', hashToken('astro_ghost')), { code: '23503' });
    } finally { await store.close(); }
  });
});

test('FK cascade: agent silinince token satırı da silinir', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('reader', hashToken('astro_cascade'));
      await withPool(async (p) => { await p.query('DELETE FROM agents WHERE id = $1', ['reader']); });
      await withPool(async (p) => {
        const left = await p.query('SELECT COUNT(*)::int AS n FROM agent_tokens WHERE agent_id = $1', ['reader']);
        assert.equal(left.rows[0].n, 0);
      });
    } finally { await store.close(); }
  });
});

test('v2: süresi geçmiş token → null; geçerli süreli token → agentId (DB saati)', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('reader', hashToken('astro_expired'), { expiresAt: new Date(Date.now() - 1000).toISOString() });
      assert.equal(await store.findAgentByHash(hashToken('astro_expired')), null);
      await store.setHash('reader', hashToken('astro_valid'), { expiresAt: new Date(Date.now() + 60_000).toISOString() });
      assert.equal(await store.findAgentByHash(hashToken('astro_valid')), 'reader');
    } finally { await store.close(); }
  });
});

test('v2: revoke → findAgentByHash null; ikinci revoke → false', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('reader', hashToken('astro_revoke'));
      assert.equal(await store.revoke('reader'), true);
      assert.equal(await store.findAgentByHash(hashToken('astro_revoke')), null);
      assert.equal(await store.revoke('reader'), false);
    } finally { await store.close(); }
  });
});

test('v2: revoke sonrası re-mint → token yeniden geçerli', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('reader', hashToken('astro_re_mint'));
      await store.revoke('reader');
      await store.setHash('reader', hashToken('astro_re_mint'));
      assert.equal(await store.findAgentByHash(hashToken('astro_re_mint')), 'reader');
    } finally { await store.close(); }
  });
});

test('v2: süreli tokenun süresiz re-mint ile rotate edilmesi → expires_at NULL (bizimsiz)', { skip }, async (t) => {
  await withPg(t, async () => {
    const store = await freshStore();
    try {
      await store.setHash('reader', hashToken('astro_ttl'), { expiresAt: new Date(Date.now() + 60_000).toISOString() });
      await store.setHash('reader', hashToken('astro_forever'));
      assert.equal(await store.findAgentByHash(hashToken('astro_forever')), 'reader');
      await withPool(async (p) => {
        const row = await p.query('SELECT expires_at, revoked_at FROM agent_tokens WHERE agent_id = $1', ['reader']);
        assert.equal(row.rows[0].expires_at, null);
        assert.equal(row.rows[0].revoked_at, null);
      });
    } finally { await store.close(); }
  });
});

test('boş url → constructor throw (boot error)', () => {
  assert.throws(() => new PostgresTokenStore(''), /DATABASE_URL tanımlı değil/);
});
