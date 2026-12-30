import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool } from "./db.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET;
const SCANNER_SECRET_KEY = process.env.SCANNER_KEY;

if (!JWT_SECRET) {
  throw new Error("JWT_SECRET is missing in environment variables");
}
if (!SCANNER_SECRET_KEY) {
  throw new Error("SCANNER_KEY is missing in environment variables");
}

const allowedOrigins = [
  process.env.CORS_ORIGIN,
  process.env.FRONTEND_ORIGIN,
  "https://edunex-saas.netlify.app",
  "http://localhost:5500",
  "http://127.0.0.1:5500"
].filter(Boolean);

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      return cb(new Error("CORS blocked"));
    }
  })
);
app.use(express.json());
function getIstDateStr(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
async function ensureColumns() {
  await pool.query(`
    ALTER TABLE attendance_logs
      ADD COLUMN IF NOT EXISTS role_type TEXT NOT NULL DEFAULT 'student',
      ADD COLUMN IF NOT EXISTS scan_date DATE NOT NULL DEFAULT CURRENT_DATE;

    ALTER TABLE attendance_alerts
      ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'in_app',
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'sent';
  `);
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    return res.json({ ok: true, db: "connected" });
  } catch {
    return res.status(500).json({ ok: false, db: "error" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password required" });
    }

    const { rows } = await pool.query(
      "SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [String(email).trim()]
    );
    const user = rows[0];
    if (!user) return res.status(401).json({ error: "Invalid credentials" });

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: "Invalid credentials" });

    const token = jwt.sign(
      { sub: user.id, role: user.role, school_id: user.school_id },
      JWT_SECRET,
      { expiresIn: "12h" }
    );

    return res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        school_id: user.school_id
      }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Login failed" });
  }
});

app.get("/api/me", authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, school_id, role, email FROM users WHERE id = $1 LIMIT 1",
      [req.user.sub]
    );
    const user = rows[0];
    if (!user) return res.status(404).json({ error: "User not found" });
    return res.json({ user });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch profile" });
  }
});

app.post("/api/attendance/scan", async (req, res) => {
  try {
    const deviceKey = req.headers["x-scanner-key"] || req.body?.device_key;
    if (!deviceKey || deviceKey !== SCANNER_SECRET_KEY) {
      return res.status(401).json({ error: "Invalid scanner key" });
    }

    const { school_id, student_code, student_name, role_type } = req.body || {};
    if (!school_id || !student_code) {
      return res.status(400).json({ error: "school_id and student_code required" });
    }

    const cleanCode = String(student_code).trim();
    const now = new Date();
const scanDate = getIstDateStr(now);
const timeStr = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
}).format(now);

    const existingRes = await pool.query(
      `SELECT * FROM attendance_logs
       WHERE school_id = $1 AND student_code = $2 AND scan_date = $3
       LIMIT 1`,
      [school_id, cleanCode, scanDate]
    );

    let eventType = "IN";
    if (existingRes.rows.length === 0) {
      await pool.query(
        `INSERT INTO attendance_logs
          (school_id, student_code, student_name, role_type, scan_date, in_time, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'present', NOW())
         ON CONFLICT (school_id, student_code, scan_date)
         DO UPDATE SET
           student_name = COALESCE(EXCLUDED.student_name, attendance_logs.student_name),
           role_type = EXCLUDED.role_type,
           scan_date = EXCLUDED.scan_date,
           in_time = COALESCE(attendance_logs.in_time, EXCLUDED.in_time),
           status = 'present',
           updated_at = NOW()`,
        [school_id, cleanCode, student_name || null, role_type || "student", scanDate, timeStr]
      );
    } else {
      eventType = "OUT";
      await pool.query(
        `UPDATE attendance_logs
         SET out_time = $1, updated_at = NOW()
         WHERE id = $2`,
        [timeStr, existingRes.rows[0].id]
      );
    }

    const msg = `Attendance ${eventType}: ${student_name || cleanCode} (${cleanCode}) at ${timeStr}`;
    await pool.query(
      `INSERT INTO attendance_alerts (school_id, student_code, channel, message_text, status)
       VALUES ($1, $2, 'in_app', $3, 'sent')`,
      [school_id, cleanCode, msg]
    );

    const recordRes = await pool.query(
      `SELECT * FROM attendance_logs
       WHERE school_id = $1 AND student_code = $2 AND scan_date = $3
       LIMIT 1`,
      [school_id, cleanCode, scanDate]
    );

    return res.json({
      ok: true,
      event: eventType,
      record: recordRes.rows[0],
      alert: msg
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Scan failed" });
  }
});

app.get("/api/attendance", authMiddleware, async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const schoolId = req.user.role === "admin" ? req.query.school_id || null : req.user.school_id;

    const { rows } = schoolId
      ? await pool.query(
          `SELECT * FROM attendance_logs
           WHERE school_id = $1 AND scan_date = $2
           ORDER BY updated_at DESC`,
          [schoolId, date]
        )
      : await pool.query(
          `SELECT * FROM attendance_logs
           WHERE scan_date = $1
           ORDER BY updated_at DESC`,
          [date]
        );

   return res.json({ date, logs: rows, records: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch attendance" });
  }
});

app.get("/api/alerts", authMiddleware, async (req, res) => {
  try {
    const schoolId = req.user.role === "admin" ? req.query.school_id || null : req.user.school_id;

    const { rows } = schoolId
      ? await pool.query(
          `SELECT * FROM attendance_alerts
           WHERE school_id = $1
           ORDER BY id DESC
           LIMIT 30`,
          [schoolId]
        )
      : await pool.query(
          `SELECT * FROM attendance_alerts
           ORDER BY id DESC
           LIMIT 30`
        );

    return res.json({ alerts: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch alerts" });
  }
});
app.delete("/api/schools/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;

  if (req.user?.role && !["admin", "super_admin", "company_admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Forbidden" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const schoolRes = await client.query(
      "SELECT id FROM schools WHERE id::text = $1 LIMIT 1",
      [id]
    );
    if (schoolRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "School not found" });
    }

    const schoolId = schoolRes.rows[0].id;

    const safeDelete = async (sql, params) => {
      await client.query("SAVEPOINT sp_del");
      try {
        await client.query(sql, params);
        await client.query("RELEASE SAVEPOINT sp_del");
      } catch (e) {
        await client.query("ROLLBACK TO SAVEPOINT sp_del");
        console.warn("Skip delete step:", e.code || e.message);
      }
    };

    await safeDelete("DELETE FROM attendance_alerts WHERE school_id = $1", [schoolId]);
    await safeDelete("DELETE FROM attendance_logs WHERE school_id = $1", [schoolId]);
    await safeDelete("DELETE FROM students WHERE school_id = $1", [schoolId]);
    await safeDelete("DELETE FROM teachers WHERE school_id = $1", [schoolId]);
    await safeDelete("DELETE FROM users WHERE school_id = $1", [schoolId]);

    await client.query("DELETE FROM schools WHERE id = $1", [schoolId]);

    await client.query("COMMIT");
    return res.json({ ok: true, deletedId: schoolId });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("DELETE /api/schools/:id error:", err);
    return res.status(500).json({
      error: "Failed to delete school",
      detail: err.message,
      code: err.code
    });
  } finally {
    client.release();
  }
});
app.post("/api/schools", authMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    if (!["admin", "super_admin", "company_admin"].includes(req.user?.role)) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { name, city, email, password, school_id } = req.body || {};
    if (!name || !email || !password) {
      return res.status(400).json({ error: "name, email, and password are required" });
    }

    const id = String(school_id || `sch-${Date.now()}`).trim();
    const cleanEmail = String(email).trim().toLowerCase();
    const passwordHash = await bcrypt.hash(String(password), 10);

    await client.query("BEGIN");
    await client.query(
      `INSERT INTO schools (id, name, city, is_active) VALUES ($1, $2, $3, 1)`,
      [id, String(name).trim(), city ? String(city).trim() : null]
    );
    const userRes = await client.query(
      `INSERT INTO users (school_id, email, password_hash, role)
       VALUES ($1, $2, $3, 'school')
       RETURNING id, school_id, email, role`,
      [id, cleanEmail, passwordHash]
    );
    await client.query("COMMIT");

    return res.status(201).json({
      ok: true,
      school: { id, name: String(name).trim(), city: city || null, is_active: 1 },
      user: userRes.rows[0]
    });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      return res.status(409).json({ error: "Email or school already exists" });
    }
    console.error("POST /api/schools error:", err);
    return res.status(500).json({ error: "Failed to create school" });
  } finally {
    client.release();
  }
});
ensureColumns()
  .then(() => {
    app.listen(PORT, () => console.log(`Edunex API running on port ${PORT}`));
  })
  .catch((err) => {
    console.error("Failed to initialize database columns:", err);
    process.exit(1);
  });