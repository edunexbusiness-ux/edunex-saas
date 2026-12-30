import "dotenv/config";
import { pool } from "./db.js";

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schools (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      school_id TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS attendance_logs (
      id SERIAL PRIMARY KEY,
      school_id TEXT NOT NULL,
      student_code TEXT NOT NULL,
      student_name TEXT,
      in_time TIMESTAMPTZ,
      out_time TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'present',
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (school_id, student_code)
    );

    CREATE TABLE IF NOT EXISTS attendance_alerts (
      id SERIAL PRIMARY KEY,
      school_id TEXT NOT NULL,
      student_code TEXT NOT NULL,
      message_text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
await pool.query(`
  CREATE UNIQUE INDEX IF NOT EXISTS attendance_logs_school_student_date_idx
  ON attendance_logs (school_id, student_code, scan_date);
`);
  console.log("Tables ready!");
  await pool.end();
}

init().catch((err) => {
  console.error(err);
  process.exit(1);
});