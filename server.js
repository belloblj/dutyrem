/**
 * DutyRem — server.js
 * Full-stack Express server:
 *   - Serves the frontend (public/)
 *   - REST API for anchors, schedules, SMS
 *   - PostgreSQL storage via Railway's DATABASE_URL
 *   - node-cron for 24/7 scheduled SMS via Vonage
 *   - Vonage SMS relay (no CORS issues)
 */

import express    from 'express';
import cors       from 'cors';
import path       from 'path';
import { fileURLToPath } from 'url';
import pg         from 'pg';
import cron       from 'node-cron';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── CONFIG ────────────────────────────────────────────────────────
const PORT         = process.env.PORT         || 3000;
const DATABASE_URL = process.env.DATABASE_URL;          // set by Railway Postgres plugin
const VONAGE_KEY   = process.env.VONAGE_API_KEY;
const VONAGE_SEC   = process.env.VONAGE_API_SECRET;
const VONAGE_FROM  = process.env.VONAGE_FROM;           // your Canadian virtual number

if (!DATABASE_URL) console.warn('[DutyRem] WARNING: DATABASE_URL not set — database features disabled');
if (!VONAGE_KEY)   console.warn('[DutyRem] WARNING: VONAGE_API_KEY not set — SMS will not send');

// ── DATABASE ──────────────────────────────────────────────────────
const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
}) : null;

/**
 * Run once on startup — creates tables if they don't exist yet.
 * Safe to run on every deploy (CREATE TABLE IF NOT EXISTS).
 */
async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS anchors (
      id         SERIAL PRIMARY KEY,
      name       TEXT NOT NULL,
      phone      TEXT NOT NULL UNIQUE,
      role       TEXT,
      service_day TEXT DEFAULT 'Sunday',
      status     TEXT DEFAULT 'Active',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id          SERIAL PRIMARY KEY,
      label       TEXT NOT NULL,
      template    TEXT NOT NULL,
      day_of_week INTEGER NOT NULL,   -- 0=Sun … 6=Sat
      send_time   TEXT NOT NULL,      -- "HH:MM" in server local time (UTC on Railway)
      active      BOOLEAN DEFAULT TRUE,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS send_log (
      id          SERIAL PRIMARY KEY,
      anchor_id   INTEGER REFERENCES anchors(id) ON DELETE SET NULL,
      anchor_name TEXT,
      phone       TEXT,
      message     TEXT,
      status      TEXT,   -- 'delivered' | 'failed'
      vonage_id   TEXT,
      error_text  TEXT,
      sent_at     TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('[DutyRem] Database ready');
}

// ── VONAGE SMS ─────────────────────────────────────────────────────
/**
 * Send a single SMS via Vonage REST API.
 * @param {string} to    - destination number e.g. "14031234567"
 * @param {string} text  - message body
 * @param {string} [apiKey]    - override env var (used when sent from frontend config)
 * @param {string} [apiSecret]
 * @param {string} [from]
 * @returns {Promise<{ok:boolean, messageId:string|null, errorText:string|null}>}
 */
async function sendSMS(to, text, apiKey = VONAGE_KEY, apiSecret = VONAGE_SEC, from = VONAGE_FROM) {
  if (!apiKey || !apiSecret) {
    return { ok: false, messageId: null, errorText: 'Vonage credentials not configured on server' };
  }

  const res  = await fetch('https://rest.nexmo.com/sms/json', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body:    JSON.stringify({ api_key: apiKey, api_secret: apiSecret, from, to, text }),
  });

  const data      = await res.json();
  const msg       = data?.messages?.[0];
  const ok        = msg?.status === '0';
  const messageId = msg?.['message-id'] || null;
  const errorText = msg?.['error-text']  || null;

  console.log(ok
    ? `[DutyRem] ✓ SMS → ${to} | id: ${messageId}`
    : `[DutyRem] ✗ SMS → ${to} | status: ${msg?.status} | ${errorText}`
  );

  return { ok, messageId, errorText };
}

/** Build a message from a template, replacing {name} {role} {day} {time}. */
function buildMessage(template, anchor) {
  const templates = {
    sunday:    `Hi {name}, reminder: you are anchoring {role} this Sunday at 9:00 AM. Please arrive 30 min early. — DutyRem`,
    wednesday: `Hi {name}, reminder: you are anchoring {role} at Wednesday service (6:00 PM). Please be on time. — DutyRem`,
    special:   `Hi {name}, there is a SPECIAL PROGRAMME this weekend. You are needed as {role}. Contact the pastor. — DutyRem`,
  };
  const tpl = templates[template] || template;
  return tpl
    .replace(/\{name\}/g, anchor.name)
    .replace(/\{role\}/g, anchor.role || 'your assigned role')
    .replace(/\{day\}/g,  anchor.service_day || 'Sunday')
    .replace(/\{time\}/g, '9:00 AM');
}

/** Send a reminder to all active anchors and log each result. */
async function runScheduledSend(schedule) {
  if (!pool) return;
  console.log(`[DutyRem] Running schedule: "${schedule.label}"`);

  const { rows: anchors } = await pool.query(
    `SELECT * FROM anchors WHERE status = 'Active'`
  );

  for (const anchor of anchors) {
    const text = buildMessage(schedule.template, anchor);
    const { ok, messageId, errorText } = await sendSMS(anchor.phone, text);

    await pool.query(
      `INSERT INTO send_log (anchor_id, anchor_name, phone, message, status, vonage_id, error_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [anchor.id, anchor.name, anchor.phone, text,
       ok ? 'delivered' : 'failed', messageId, errorText]
    );

    // Vonage Canada rate limit: 1 SMS/second
    await new Promise(r => setTimeout(r, 1100));
  }
}

// ── CRON SCHEDULER ─────────────────────────────────────────────────
// Runs every minute, checks all active schedules for a time match.
// Railway servers run in UTC — schedules are stored and matched in UTC.
let cronJob = null;

function startCron() {
  if (cronJob) cronJob.stop();
  cronJob = cron.schedule('* * * * *', async () => {
    if (!pool) return;
    const now  = new Date();
    const dow  = now.getUTCDay();                                       // 0–6
    const time = `${String(now.getUTCHours()).padStart(2,'0')}:${String(now.getUTCMinutes()).padStart(2,'0')}`;

    const { rows } = await pool.query(
      `SELECT * FROM schedules WHERE active = TRUE AND day_of_week = $1 AND send_time = $2`,
      [dow, time]
    );

    for (const schedule of rows) {
      runScheduledSend(schedule).catch(e =>
        console.error(`[DutyRem] Schedule "${schedule.label}" error:`, e.message)
      );
    }
  });
  console.log('[DutyRem] Cron scheduler started (checks every minute)');
}

// ── EXPRESS APP ────────────────────────────────────────────────────
const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

// Serve the frontend from /public
app.use(express.static(path.join(__dirname, 'public')));

// ── HEALTH ─────────────────────────────────────────────────────────
app.get('/api/health', async (_req, res) => {
  const dbOk = pool ? await pool.query('SELECT 1').then(() => true).catch(() => false) : false;
  res.json({
    status:   'ok',
    db:       dbOk ? 'connected' : 'not connected',
    vonage:   VONAGE_KEY ? 'configured' : 'not configured',
    time_utc: new Date().toISOString(),
  });
});

// ── ANCHORS API ─────────────────────────────────────────────────────

// GET all anchors
app.get('/api/anchors', async (_req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { rows } = await pool.query(`SELECT * FROM anchors ORDER BY name`);
  res.json(rows);
});

// POST — create anchor
app.post('/api/anchors', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { name, phone, role, service_day, status } = req.body;
  if (!name || !phone) return res.status(400).json({ error: 'name and phone are required' });

  try {
    const { rows } = await pool.query(
      `INSERT INTO anchors (name, phone, role, service_day, status)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [name, phone.replace(/\D/g,''), role, service_day || 'Sunday', status || 'Active']
    );
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Phone number already exists' });
    res.status(500).json({ error: e.message });
  }
});

// PATCH — update anchor status
app.patch('/api/anchors/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { name, phone, role, service_day, status } = req.body;
  const { rows } = await pool.query(
    `UPDATE anchors SET name=$1, phone=$2, role=$3, service_day=$4, status=$5
     WHERE id=$6 RETURNING *`,
    [name, phone, role, service_day, status, req.params.id]
  );
  res.json(rows[0]);
});

// DELETE anchor
app.delete('/api/anchors/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  await pool.query(`DELETE FROM anchors WHERE id = $1`, [req.params.id]);
  res.json({ deleted: true });
});

// ── SCHEDULES API ───────────────────────────────────────────────────

// GET all schedules
app.get('/api/schedules', async (_req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { rows } = await pool.query(`SELECT * FROM schedules ORDER BY day_of_week, send_time`);
  res.json(rows);
});

// POST — create schedule
app.post('/api/schedules', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { label, template, day_of_week, send_time } = req.body;
  if (!label || day_of_week === undefined || !send_time) {
    return res.status(400).json({ error: 'label, day_of_week, send_time are required' });
  }
  const { rows } = await pool.query(
    `INSERT INTO schedules (label, template, day_of_week, send_time)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [label, template || 'sunday', parseInt(day_of_week), send_time]
  );
  res.status(201).json(rows[0]);
});

// PATCH — toggle active
app.patch('/api/schedules/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const { active } = req.body;
  const { rows } = await pool.query(
    `UPDATE schedules SET active=$1 WHERE id=$2 RETURNING *`,
    [active, req.params.id]
  );
  res.json(rows[0]);
});

// DELETE schedule
app.delete('/api/schedules/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  await pool.query(`DELETE FROM schedules WHERE id = $1`, [req.params.id]);
  res.json({ deleted: true });
});

// ── SMS API ─────────────────────────────────────────────────────────

// POST /api/send — send SMS immediately (from UI "Send Now" button)
app.post('/api/send', async (req, res) => {
  // Credentials: use server env vars if set, else accept from request body (frontend config)
  const apiKey    = VONAGE_KEY   || req.body.api_key;
  const apiSecret = VONAGE_SEC   || req.body.api_secret;
  const from      = VONAGE_FROM  || req.body.from;
  const { to, text, anchor_id, anchor_name } = req.body;

  if (!to || !text) return res.status(400).json({ error: 'to and text are required' });

  const { ok, messageId, errorText } = await sendSMS(to, text, apiKey, apiSecret, from);

  // Log to DB if available
  if (pool) {
    await pool.query(
      `INSERT INTO send_log (anchor_id, anchor_name, phone, message, status, vonage_id, error_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [anchor_id || null, anchor_name || null, to, text,
       ok ? 'delivered' : 'failed', messageId, errorText]
    ).catch(() => {});
  }

  res.status(ok ? 200 : 502).json({ ok, messageId, errorText });
});

// POST /api/send-bulk — send to all active anchors
app.post('/api/send-bulk', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });

  const apiKey    = VONAGE_KEY   || req.body.api_key;
  const apiSecret = VONAGE_SEC   || req.body.api_secret;
  const from      = VONAGE_FROM  || req.body.from;
  const { template, target_phone } = req.body;  // target_phone = single anchor, else all

  const query = target_phone
    ? `SELECT * FROM anchors WHERE phone = $1`
    : `SELECT * FROM anchors WHERE status = 'Active'`;
  const params = target_phone ? [target_phone] : [];
  const { rows: anchors } = await pool.query(query, params);

  const results = [];
  for (const anchor of anchors) {
    const text = buildMessage(template || 'sunday', anchor);
    const { ok, messageId, errorText } = await sendSMS(anchor.phone, text, apiKey, apiSecret, from);

    await pool.query(
      `INSERT INTO send_log (anchor_id, anchor_name, phone, message, status, vonage_id, error_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [anchor.id, anchor.name, anchor.phone, text,
       ok ? 'delivered' : 'failed', messageId, errorText]
    );
    results.push({ name: anchor.name, phone: anchor.phone, ok, messageId, errorText });
    await new Promise(r => setTimeout(r, 1100));
  }

  res.json({ sent: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results });
});

// ── SEND LOG API ────────────────────────────────────────────────────
app.get('/api/logs', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  const limit = parseInt(req.query.limit) || 50;
  const { rows } = await pool.query(
    `SELECT * FROM send_log ORDER BY sent_at DESC LIMIT $1`, [limit]
  );
  res.json(rows);
});

// Catch-all — serve index.html for any non-API route (SPA support)
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

// ── BOOT ────────────────────────────────────────────────────────────
async function boot() {
  await initDb();
  startCron();
  app.listen(PORT, () => {
    console.log(`[DutyRem] Server running on port ${PORT}`);
    console.log(`[DutyRem] Frontend: http://localhost:${PORT}`);
    console.log(`[DutyRem] API:      http://localhost:${PORT}/api/health`);
  });
}

boot().catch(e => {
  console.error('[DutyRem] Boot error:', e.message);
  process.exit(1);
});
