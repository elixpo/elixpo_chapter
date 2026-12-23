import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { files, migratedDatabase } from "./d1";

const schema = (db: DatabaseSync) =>
  db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();

test("every migration has a rollback of the same name", () => {
  expect(files("migrations/rollback").map((f) => f.name)).toEqual(files("migrations").map((f) => f.name));
});

test("each rollback returns the schema to what it was before", () => {
  const db = new DatabaseSync(":memory:");
  const before: unknown[] = [];
  for (const { sql } of files("migrations")) {
    before.push(schema(db));
    db.exec(sql);
  }
  for (const [index, { name, sql }] of [...files("migrations/rollback").entries()].reverse()) {
    db.exec(sql);
    const strip = (rows: any) => rows.map((r: any) => ({ ...r, sql: r.sql?.replace(/\s+/g, "").replaceAll('"', "") }));
    expect(strip(schema(db)), name).toEqual(strip(before[index]));
  }
});

test("messages stay searchable through edits and deletes", () => {
  const db = migratedDatabase();
  db.exec("INSERT INTO users (id, email, created_at, last_seen_at) VALUES ('u', 'u@example.com', 0, 0)");
  db.exec(
    "INSERT INTO conversations (id, user_id, title, model, created_at, updated_at) VALUES ('c','u','t','quick',0,0)",
  );
  db.exec(
    "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m','c','user','coral reef',0)",
  );
  const hits = (word: string) =>
    db.prepare("SELECT COUNT(*) AS n FROM message_search WHERE message_search MATCH ?").get(word)?.n;
  expect(hits("reef")).toBe(1);
  db.exec("UPDATE messages SET content = 'tide pool' WHERE id = 'm'");
  expect([hits("reef"), hits("tide")]).toEqual([0, 1]);
  db.exec("DELETE FROM messages WHERE id = 'm'");
  expect(hits("tide")).toBe(0);
});
