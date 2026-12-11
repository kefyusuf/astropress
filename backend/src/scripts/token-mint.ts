import 'reflect-metadata';
import { FileAgentRegistry, defaultAgentsFile } from '../security/infrastructure/file-agent-registry';
import { FileTokenStore, defaultTokenStoreFile } from '../security/infrastructure/file-token-store';
import { PostgresAgentRegistry } from '../security/infrastructure/postgres-agent-registry';
import { PostgresTokenStore } from '../security/infrastructure/postgres-token-store';
import { AgentRegistry } from '../security/application/agent-registry';
import { TokenStore } from '../security/application/token-store';
import { MintToken } from '../security/application/mint-token';
import { UnknownAgentError } from '../security/domain/errors';

// Token mint / revoke CLI:
//   token:mint -- <agentId> [--expires <ISO8601 | 30d | 12h | 45m>]  → plaintext token BİR KEZ basılır
//   token:mint -- revoke <agentId>                                   → aktif token iptal edilir
// Store'da yalnız sha256 hash. Re-mint = rotate. stdout yalnız token'ı taşır (bilgi mesajları stderr'de).
// ASTROPRESS_STORAGE=postgres → shared DB (multi-instance); değilse file (parity). Bridge CLI emsali.
const USAGE = [
  'Kullanım:',
  '  token:mint -- <agentId> [--expires <ISO8601 | <n>d | <n>h | <n>m>]',
  '  token:mint -- revoke <agentId>',
].join('\n');

interface CliArgs {
  command: 'mint' | 'revoke';
  agentId?: string;
  expires?: string;
  /** Kullanım hatası mesajı; yoksa argümanlar geçerli. */
  error?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { command: 'mint' };
  const rest = [...argv];
  if (rest[0] === 'revoke') {
    args.command = 'revoke';
    rest.shift();
  }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--expires') {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('-')) return { ...args, error: 'eksik --expires değeri' };
      args.expires = value;
      i++;
    } else if (a.startsWith('--expires=')) {
      args.expires = a.slice('--expires='.length);
    } else if (a.startsWith('-')) {
      return { ...args, error: `Bilinmeyen seçenek: ${a}` };
    } else if (args.agentId === undefined) {
      args.agentId = a;
    } else {
      return { ...args, error: `Fazladan argüman: ${a}` };
    }
  }
  if (args.command === 'revoke' && args.expires !== undefined) return { ...args, error: 'revoke ile --expires kullanılamaz' };
  return args;
}

// --expires değeri: göreli süre (<n>d | <n>h | <n>m; en fazla 365 gün) ya da ISO8601 anı (YYYY-MM-DD[T...]).
// Ayrıştırılamayan, sıfır ve geçmiş değerler reddedilir — yanlışlıkla ölü token üretilmesin.
// Dönüş: ISO8601 anı; geçersizse null.
function resolveExpiry(raw: string): string | null {
  const rel = raw.match(/^(\d+)(d|h|m)$/);
  if (rel) {
    const unitMs = rel[2] === 'd' ? 86_400_000 : rel[2] === 'h' ? 3_600_000 : 60_000;
    const ms = Number(rel[1]) * unitMs;
    if (ms <= 0 || ms > 365 * 86_400_000) return null;
    return new Date(Date.now() + ms).toISOString();
  }
  const t = /^\d{4}-\d{2}-\d{2}(T.*)?$/.test(raw) ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(t) || t <= Date.now()) return null;
  return new Date(t).toISOString();
}

function usageError(message?: string): void {
  if (message) console.error(message);
  console.error(USAGE);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) return usageError(args.error);
  if (!args.agentId) return usageError();
  const expiresAt = args.expires === undefined ? undefined : resolveExpiry(args.expires);
  if (expiresAt === null) return usageError(`Geçersiz süre: ${args.expires} (ISO8601 anı ya da <n>d | <n>h | <n>m; en fazla 365 gün, geçmişte değil)`);

  const postgres = process.env.ASTROPRESS_STORAGE === 'postgres';
  const url = process.env.DATABASE_URL || '';
  const pgRegistry = postgres ? new PostgresAgentRegistry(url, defaultAgentsFile()) : null;
  const pgStore = postgres ? new PostgresTokenStore(url) : null;
  const registry: AgentRegistry = pgRegistry ?? new FileAgentRegistry(defaultAgentsFile());
  const store: TokenStore = pgStore ?? new FileTokenStore(defaultTokenStoreFile());
  try {
    if (pgRegistry) await pgRegistry.init();
    if (pgStore) await pgStore.init();
    // Agent mint ve revoke için ortak doğrulanır (bilinmeyen → UnknownAgentError).
    const agent = await registry.getAgent(args.agentId);
    if (args.command === 'revoke') {
      if (!(await store.revoke(agent.id))) {
        console.error(`İptal edilecek aktif token yok: ${agent.id}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Token iptal edildi: ${agent.id}`);
      return;
    }
    const token = await new MintToken(registry, store).execute(agent.id, { expiresAt });
    console.log(token);
    if (expiresAt) console.error(`Bitiş: ${expiresAt}`);
  } catch (err) {
    if (err instanceof UnknownAgentError) {
      console.error(`Bilinmeyen agent: ${args.agentId}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  } finally {
    if (pgRegistry) await pgRegistry.close().catch(() => {});
    if (pgStore) await pgStore.close().catch(() => {});
  }
}

void main();
