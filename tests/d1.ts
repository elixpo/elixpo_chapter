import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const files = (dir: string) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(`${dir}/${name}`, "utf8") }));

export function migratedDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const { sql } of files("migrations")) db.exec(sql);
  return db;
}

/** The part of the D1 interface this app uses, over an in-memory SQLite. */
export function d1(db: DatabaseSync): D1Database {
  const write = (sql: string, values: unknown[]) => ({
    success: true,
    meta: { changes: Number(db.prepare(sql).run(...(values as any[])).changes) },
  });
  const statement = (sql: string, values: unknown[] = []): any => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => db.prepare(sql).get(...(values as any[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(values as any[])), success: true }),
    run: async () => write(sql, values),
    write: () => write(sql, values),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        // Without a pause in between: D1 runs a batch on its own, and so must this.
        const out = list.map((item) => item.write());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}
