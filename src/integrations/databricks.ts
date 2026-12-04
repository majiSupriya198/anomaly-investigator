// Read-only Databricks SQL access. Mirrors product-validation-tool's guard: only SELECT/WITH/DESCRIBE/SHOW.
import { DBSQLClient } from '@databricks/sql';

export interface SqlSource {
  query<T = Record<string, unknown>>(sql: string, params?: Record<string, string | number>): Promise<T[]>;
  close(): Promise<void>;
}

const ALLOWED = /^\s*(select|with|describe|show)\b/i;
const FORBIDDEN = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|optimize|vacuum)\b/i;

export function assertReadOnly(sql: string) {
  const stripped = sql.replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''");
  if (!ALLOWED.test(stripped)) throw new Error('Only SELECT/WITH/DESCRIBE/SHOW statements are allowed');
  if (FORBIDDEN.test(stripped)) throw new Error('Statement contains a write/DDL keyword');
  if (stripped.replace(/;\s*$/, '').includes(';')) throw new Error('Multiple statements are not allowed');
}

export class DatabricksSource implements SqlSource {
  private client = new DBSQLClient();
  private session: Awaited<ReturnType<Awaited<ReturnType<DBSQLClient['connect']>>['openSession']>> | null = null;

  constructor(private cfg: { host: string; path: string; token: string; timeoutSec?: number }) {}

  static fromEnv(env = process.env) {
    const host = env.DBX_HOST, path = env.DBX_HTTP_PATH ?? (env.DBX_WAREHOUSE_ID && `/sql/1.0/warehouses/${env.DBX_WAREHOUSE_ID}`), token = env.DBX_TOKEN;
    if (!host || !path || !token) throw new Error('Databricks not configured: set DBX_HOST, DBX_HTTP_PATH and DBX_TOKEN');
    return new DatabricksSource({ host: host.replace(/^https?:\/\//, ''), path, token, timeoutSec: Number(env.DBX_QUERY_TIMEOUT ?? 300) });
  }

  private async open() {
    if (this.session) return this.session;
    const conn = await this.client.connect({ host: this.cfg.host, path: this.cfg.path, token: this.cfg.token });
    this.session = await conn.openSession();
    return this.session;
  }

  async query<T = Record<string, unknown>>(sql: string, params: Record<string, string | number> = {}): Promise<T[]> {
    assertReadOnly(sql);
    const s = await this.open();
    const op = await s.executeStatement(sql, {
      namedParameters: Object.keys(params).length ? params : undefined,
      queryTimeout: this.cfg.timeoutSec,
    });
    try { return (await op.fetchAll()) as T[]; } finally { await op.close(); }
  }

  async close() {
    try { await this.session?.close(); } finally { await this.client.close(); }
  }
}
