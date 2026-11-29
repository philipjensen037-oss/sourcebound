import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { migrationSql, migrations } from "./schema.ts";

export type Db = {
  query<T extends Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
};

type PostgresClient = {
  unsafe: (query: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
  end: () => Promise<void>;
};

export async function createPostgres(databaseUrl: string): Promise<Db> {
  const postgres = (await import("postgres")).default;
  const sql = postgres(databaseUrl, {
    max: 1,
    ssl: /localhost|127\.0\.0\.1/.test(databaseUrl) ? false : "require",
    idle_timeout: 20,
  }) as unknown as PostgresClient;
  return {
    async query<T extends Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> {
      const rows = await sql.unsafe(statement, params);
      return rows as T[];
    },
    async exec(statement: string): Promise<void> {
      await sql.unsafe(statement);
    },
  };
}

export async function createLocalDb(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../../.data/pglite");
  mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir);
  return wrapPglite(pg);
}

export async function createMemoryDb(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  return wrapPglite(new PGlite());
}

type PgliteLike = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  exec: (sql: string) => Promise<unknown>;
};

function wrapPglite(pg: PgliteLike): Db {
  return {
    async query<T extends Record<string, unknown>>(statement: string, params: unknown[] = []): Promise<T[]> {
      const result = await pg.query(statement, params);
      return result.rows as T[];
    },
    async exec(statement: string): Promise<void> {
      await pg.exec(statement);
    },
  };
}

export function migrationStatements(sql: string = migrationSql): string[] {
  return sql
    .split(/;\s*\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("--"));
}

export async function migrate(db: Db): Promise<void> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = new Set((await db.query<{ id: string }>("SELECT id FROM schema_migrations")).map((row) => row.id));
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    for (const statement of migrationStatements(migration.sql)) {
      await db.exec(statement);
    }
    await db.query("INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [migration.id]);
  }
}
