# Database migrations

D1 schema for `elixpochat`. Wrangler applies the `.sql` files in this folder in
filename order and records each one in the `d1_migrations` table.

```bash
npm run db:migrate        # local
npm run db:migrate:prod   # production
```

- Add a new numbered file for every change. Never edit one that has been applied.
- `rollback/` holds the reverse of each migration. Wrangler does not read it; run
  a file by hand with `wrangler d1 execute elixpochat --file <path>`, newest first.

## First production run

Files 0001 to 0004 used to live in `worker/migrations/<name>/up.sql`, a layout
Wrangler does not read, so any tables already in production were created by hand
and are not recorded. Check before the first `db:migrate:prod`:

```bash
npx wrangler d1 execute elixpochat --remote --command \
  "SELECT name FROM sqlite_master WHERE type='table'"
```

If `podcasts` or `conversations` is listed, mark the files that already ran, so
the `ALTER TABLE` statements in 0002 and 0003 do not fail as duplicates:

```sql
CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
INSERT INTO d1_migrations (name) VALUES
  ('0001_initial.sql'), ('0002_add_fields.sql'),
  ('0003_add_transcript.sql'), ('0004_add_chat_schema.sql');
```

List only the files whose tables and columns are really there.
