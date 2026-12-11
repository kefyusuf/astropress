import { createHash } from 'node:crypto';

export const TOKEN_STORE = Symbol('TOKEN_STORE');

// API key hash: high-entropy random token → sha256 hex (GitHub/Sanctum normu; parola değil, slow hash YAGNI).
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface MintOptions {
  /** ISO timestamp; belirtilirse token bu andan sonra geçersiz sayılır. */
  expiresAt?: string | null;
}

export interface TokenStore {
  /** Sadece revoked/expired olmayan token'ın agentId'sini döndürür. */
  findAgentByHash(hash: string): Promise<string | null>;
  /** agent'ın aktif token'ını yazar (rotate). opts.expiresAt süreli mint için — her iki adapter uygular. */
  setHash(agentId: string, hash: string, opts?: MintOptions): Promise<void>;
  /**
   * agent'ın aktif token'ını iptal eder; iptal edilmemiş bir token vardıysa true.
   * Zorunlu (issue #10 takip): opsiyonel kalsaydı revoke'u olmayan bir adapter iptali
   * sessizce atlayabilirdi — auth'ta fail-open.
   */
  revoke(agentId: string): Promise<boolean>;
}