import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { hashToken } from '../../src/security/application/token-store';
import { PostgresTokenStore } from '../../src/security/infrastructure/postgres-token-store';
import { SkipTest } from '../sites/site-repository.contract';

const url = process.env.DATABASE_URL;
const skip = url ? undefined : 'DATABASE_URL tanımlı değil — Postgres CLI testi atlandı';

const FIXTURE = {
  'content-studio': { name: 'İçerik Stüdyosu', perms: { create: true, edit: true, delete: true, commerce: false, publish: false } },
};

function makeAgentsFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-cli-'));
  const file = path.join(dir, 'agents.json');
  fs.writeFileSync(file, JSON.stringify(FIXTURE), 'utf8');
  return file;
}

function runCli(args: string[], env: Record<string, string>) {
  // __dirname = dist/test/security → dist/src/scripts (cwd'den bağımsız, repo walk emsali).
  const script = path.join(__dirname, '..', '..', 'src', 'scripts', 'token-mint.js');
  return spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

const TOKEN_FILE = 'agent-tokens.json';

type StoredToken = { hash: string; expiresAt?: string | null; revokedAt?: string | null };

// File modu store içeriği (v2): CLI'nin yazdığı yaşam döngüsü alanları doğrulanır.
function readTokens(state: string): Record<string, StoredToken> {
  const doc = JSON.parse(fs.readFileSync(path.join(state, TOKEN_FILE), 'utf8')) as { tokens: Record<string, StoredToken> };
  return doc.tokens;
}

// File modu: geçici agents.json + state dizini; fn bitince temizlenir.
function withFileCli(fn: (env: Record<string, string>, state: string) => void): void {
  const agentsFile = makeAgentsFile();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-cli-state-'));
  try {
    fn({ ASTROPRESS_AGENTS_FILE: agentsFile, ASTROPRESS_STATE: state, ASTROPRESS_STORAGE: '' }, state);
  } finally {
    fs.rmSync(path.dirname(agentsFile), { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
}

async function withPool(fn: (p: Pool) => Promise<void>): Promise<void> {
  const p = new Pool({ connectionString: url! });
  try { await fn(p); } finally { await p.end(); }
}

// Postgres şemasını sıfırlar. FK (agent_tokens → agents) yüzünden düşürme sırası önce agent_tokens;
// v1Tokens=true iken agent_tokens bilerek v1 şemasıyla kurulur (CLI boot'unun migration'ı gerçek v1
// tablosu üzerinde çalışsın). Bağlantı hatası → skip; DDL hatası → test hatası (sessiz atlanmasın).
async function resetPg(v1Tokens: boolean): Promise<void> {
  const p = new Pool({ connectionString: url! });
  try { await p.query('SELECT 1'); }
  catch { await p.end().catch(() => {}); throw new SkipTest('Postgres sunucusuna ulaşılamıyor'); }
  try {
    await p.query('DROP TABLE IF EXISTS agent_tokens');
    await p.query('DROP TABLE IF EXISTS agents');
    if (v1Tokens) await p.query('CREATE TABLE agent_tokens (agent_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE)');
  } finally { await p.end(); }
}

async function withPg(t: { skip: (m: string) => void }, fn: () => Promise<void>): Promise<void> {
  try { await fn(); }
  catch (e) { if (e instanceof SkipTest) { t.skip(e.message); return; } throw e; }
}

test('CLI file modu: mint → stdout astro_ token (parity)', () => {
  const agentsFile = makeAgentsFile();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'astropress-cli-state-'));
  try {
    const r = runCli(['content-studio'], { ASTROPRESS_AGENTS_FILE: agentsFile, ASTROPRESS_STATE: state, ASTROPRESS_STORAGE: '' });
    assert.equal(r.status, 0);
    assert.match(r.stdout.trim(), /^astro_[A-Za-z0-9_-]{43}$/);
  } finally {
    fs.rmSync(path.dirname(agentsFile), { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

// --- Issue #10 takip: --expires / revoke (file modu; Postgres karşılığı aşağıda) ---

test('CLI file modu: --expires 1h → token + expiresAt yazılır (revokedAt null)', () => {
  withFileCli((env, state) => {
    const before = Date.now();
    const r = runCli(['content-studio', '--expires', '1h'], env);
    assert.equal(r.status, 0, r.stderr);
    const token = r.stdout.trim();
    assert.match(token, /^astro_[A-Za-z0-9_-]{43}$/);
    const stored = readTokens(state)['content-studio'];
    assert.equal(stored.hash, hashToken(token));
    assert.equal(stored.revokedAt, null);
    assert.ok(stored.expiresAt);
    // Pencere geniş: süre CLI süreci kendi içinde hesaplar (spawn gecikmesi `before`'dan sonraya düşer).
    const skew = Date.parse(stored.expiresAt) - before;
    assert.ok(skew > 3_500_000 && skew <= 3_700_000, `expiresAt sapma=${skew}ms`);
    assert.match(r.stderr, /Bitiş: /);
  });
});

test('CLI file modu: göreli birimler d/h/m ve ISO8601 anı kabul edilir', () => {
  withFileCli((env, state) => {
    const cases: [string, number][] = [['30d', 30 * 86_400_000], ['12h', 12 * 3_600_000], ['45m', 45 * 60_000]];
    for (const [value, expected] of cases) {
      const before = Date.now();
      const r = runCli(['content-studio', '--expires', value], env);
      assert.equal(r.status, 0, r.stderr);
      const stored = readTokens(state)['content-studio'];
      assert.ok(stored.expiresAt);
      const skew = Date.parse(stored.expiresAt) - before;
      // ±10s: spawn gecikmesi sapmayı expected'ın üzerine çıkarır
      assert.ok(Math.abs(skew - expected) <= 10_000, `${value}: sapma=${skew}ms`);
    }
    const iso = new Date(Date.now() + 3_600_000).toISOString();
    assert.equal(runCli(['content-studio', '--expires', iso], env).status, 0);
    assert.equal(readTokens(state)['content-studio'].expiresAt, iso);
  });
});

test('CLI file modu: geçersiz süre → exit 1, token üretilmez', () => {
  withFileCli((env, state) => {
    for (const bad of ['abc', '0d', '500d', '5', '2000-01-01T00:00:00Z']) {
      const r = runCli(['content-studio', '--expires', bad], env);
      assert.equal(r.status, 1, `--expires ${bad}`);
      assert.match(r.stderr, /Geçersiz süre/);
      assert.equal(r.stdout, '');
    }
    assert.equal(fs.existsSync(path.join(state, TOKEN_FILE)), false);
  });
});

test('CLI file modu: revoke → token iptal; ikinci revoke → exit 1', () => {
  withFileCli((env, state) => {
    assert.equal(runCli(['content-studio'], env).status, 0);
    const first = runCli(['revoke', 'content-studio'], env);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Token iptal edildi: content-studio/);
    assert.ok(readTokens(state)['content-studio'].revokedAt);
    const second = runCli(['revoke', 'content-studio'], env);
    assert.equal(second.status, 1);
    assert.match(second.stderr, /İptal edilecek aktif token yok: content-studio/);
  });
});

test('CLI file modu: kullanım hataları → exit 1 + kullanım metni, store\'a dokunmaz', () => {
  withFileCli((env, state) => {
    const cases: string[][] = [[], ['content-studio', '--bogus'], ['content-studio', '--expires'], ['revoke', 'content-studio', '--expires', '1h'], ['a', 'b']];
    for (const args of cases) {
      const r = runCli(args, env);
      assert.equal(r.status, 1, JSON.stringify(args));
      assert.match(r.stderr, /Kullanım:/);
      assert.equal(r.stdout, '');
    }
    assert.equal(fs.existsSync(path.join(state, TOKEN_FILE)), false);
  });
});

test('CLI file modu: bilinmeyen agent → mint ve revoke exit 1', () => {
  withFileCli((env) => {
    for (const args of [['ghost'], ['revoke', 'ghost']]) {
      const r = runCli(args, env);
      assert.equal(r.status, 1, JSON.stringify(args));
      assert.match(r.stderr, /Bilinmeyen agent: ghost/);
    }
  });
});

test('CLI postgres: mint → stdout token + DB hash doğrulama (v1 tablo migration\'ı ile)', { skip }, async (t) => {
  await withPg(t, async () => {
    await resetPg(true);
    const agentsFile = makeAgentsFile();
    try {
      const r = runCli(['content-studio'], { ASTROPRESS_STORAGE: 'postgres', DATABASE_URL: url!, ASTROPRESS_AGENTS_FILE: agentsFile });
      assert.equal(r.status, 0, r.stderr);
      const token = r.stdout.trim();
      assert.match(token, /^astro_[A-Za-z0-9_-]{43}$/);
      await withPool(async (p) => {
        const res = await p.query('SELECT token_hash, expires_at, revoked_at FROM agent_tokens WHERE agent_id = $1', ['content-studio']);
        assert.equal(res.rows.length, 1);
        assert.equal(res.rows[0].token_hash, hashToken(token));
        assert.equal(res.rows[0].expires_at, null); // süre verilmedi → bizimsiz
        assert.equal(res.rows[0].revoked_at, null);
      });
    } finally {
      fs.rmSync(path.dirname(agentsFile), { recursive: true, force: true });
    }
  });
});

test('CLI postgres: --expires 1h → expires_at; revoke → token geçersiz + ikinci revoke exit 1', { skip }, async (t) => {
  await withPg(t, async () => {
    await resetPg(true);
    const agentsFile = makeAgentsFile();
    const env = { ASTROPRESS_STORAGE: 'postgres', DATABASE_URL: url!, ASTROPRESS_AGENTS_FILE: agentsFile };
    const store = new PostgresTokenStore(url!);
    try {
      const before = Date.now();
      const minted = runCli(['content-studio', '--expires', '1h'], env);
      assert.equal(minted.status, 0, minted.stderr);
      const token = minted.stdout.trim();
      assert.match(token, /^astro_[A-Za-z0-9_-]{43}$/);
      await withPool(async (p) => {
        const res = await p.query('SELECT expires_at, revoked_at FROM agent_tokens WHERE agent_id = $1', ['content-studio']);
        const row = res.rows[0];
        const skew = Date.parse(row.expires_at.toISOString()) - before;
        assert.ok(skew > 3_500_000 && skew <= 3_700_000, `expires_at sapma=${skew}ms`);
        assert.equal(row.revoked_at, null);
      });
      // Süreli token gerçek kimlik doğrulamasından geçer (file moduyla aynı davranış)
      assert.equal(await store.findAgentByHash(hashToken(token)), 'content-studio');
      const revoked = runCli(['revoke', 'content-studio'], env);
      assert.equal(revoked.status, 0, revoked.stderr);
      assert.equal(await store.findAgentByHash(hashToken(token)), null);
      await withPool(async (p) => {
        const res = await p.query('SELECT revoked_at FROM agent_tokens WHERE agent_id = $1', ['content-studio']);
        assert.ok(res.rows[0].revoked_at instanceof Date);
      });
      const again = runCli(['revoke', 'content-studio'], env);
      assert.equal(again.status, 1);
      assert.match(again.stderr, /İptal edilecek aktif token yok: content-studio/);
    } finally {
      await store.close();
      fs.rmSync(path.dirname(agentsFile), { recursive: true, force: true });
    }
  });
});

test('CLI postgres: bilinmeyen agent → mint ve revoke exit 1', { skip }, async (t) => {
  await withPg(t, async () => {
    await resetPg(false);
    const agentsFile = makeAgentsFile();
    const env = { ASTROPRESS_STORAGE: 'postgres', DATABASE_URL: url!, ASTROPRESS_AGENTS_FILE: agentsFile };
    try {
      for (const args of [['ghost'], ['revoke', 'ghost']]) {
        const r = runCli(args, env);
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, /Bilinmeyen agent: ghost/);
      }
    } finally {
      fs.rmSync(path.dirname(agentsFile), { recursive: true, force: true });
      await resetPg(false).catch(() => {}); // sonraki spec'ler temiz şemayla başlasın
    }
  });
});