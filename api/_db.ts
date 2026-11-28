import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);
const pg = require("pg") as typeof import("pg");

let pool: import("pg").Pool | null = null;

function getConnectionString() {
  return process.env.DB_URI || process.env.DATABASE_URL || "";
}

export function getPool() {
  if (!pool) {
    const connectionString = getConnectionString();
    if (!connectionString) throw new Error("DB_URI is not set");
    const needsSsl = !/sslmode=disable/i.test(connectionString) && !/localhost|127\.0\.0\.1/.test(connectionString);
    pool = new pg.Pool({
      connectionString,
      ssl: needsSsl ? { rejectUnauthorized: false } : false,
      max: 3,
    });
  }
  return pool;
}

export async function withClient<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function ensureSchema() {
  await withClient(async (c) => {
    await c.query(`
      CREATE TABLE IF NOT EXISTS cpe417_group_selections (
        group_id INTEGER NOT NULL,
        student_sn INTEGER NOT NULL,
        subtopic_index INTEGER,
        role_id TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (group_id, student_sn)
      );
      CREATE INDEX IF NOT EXISTS idx_cpe417_group_selections_group ON cpe417_group_selections(group_id);
      ALTER TABLE cpe417_group_selections ADD COLUMN IF NOT EXISTS whatsapp TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cpe417_group_selections_one_presenter
        ON cpe417_group_selections(group_id, subtopic_index)
        WHERE role_id = 'presenter' AND subtopic_index IS NOT NULL;

      CREATE TABLE IF NOT EXISTS cpe417_group_materials (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        group_id INTEGER NOT NULL,
        student_sn INTEGER NOT NULL,
        uploader_name TEXT NOT NULL,
        uploader_reg_no TEXT NOT NULL,
        subtopic_index INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('file', 'link')),
        title TEXT NOT NULL,
        note TEXT,
        storage_path TEXT,
        file_name TEXT,
        mime_type TEXT,
        size_bytes BIGINT,
        external_url TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_cpe417_group_materials_group ON cpe417_group_materials(group_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS cpe417_students (
        reg_no TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        group_id INTEGER NOT NULL,
        student_sn INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_cpe417_students_group ON cpe417_students(group_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_cpe417_students_group_sn ON cpe417_students(group_id, student_sn);
    `);
  });
}

export function loadData() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  // Read the copies bundled alongside the API functions, so serverless
  // deployments don't depend on the client's src/data folder.
  const groupsPath = path.join(__dirname, "_data", "groups.json");
  const topicsPath = path.join(__dirname, "_data", "topics.json");
  const fs = require("fs") as typeof import("fs");
  const groups = JSON.parse(fs.readFileSync(groupsPath, "utf8"));
  const topics = JSON.parse(fs.readFileSync(topicsPath, "utf8"));
  return { groups, topics };
}
