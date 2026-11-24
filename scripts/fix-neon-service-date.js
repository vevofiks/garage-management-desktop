const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

function loadEnv() {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

loadEnv();

const url = process.env.CLOUD_DATABASE_URL || process.env.DATABASE_URL;
if (!url || !url.startsWith('postgres')) {
  console.error('DATABASE_URL / CLOUD_DATABASE_URL missing');
  process.exit(1);
}

(async () => {
  const pool = new Pool({
    connectionString: url,
    ssl: { rejectUnauthorized: false },
  });
  const client = await pool.connect();
  try {
    await client.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS service_date TEXT');
    await client.query(
      "UPDATE invoices SET service_date = to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') WHERE service_date IS NULL"
    );
    await client.query(
      'CREATE INDEX IF NOT EXISTS idx_pg_invoices_service_date ON invoices(service_date)'
    );
    const cols = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'invoices' ORDER BY ordinal_position"
    );
    console.log('invoices columns:', cols.rows.map((r) => r.column_name).join(', '));
    console.log('Fixed: service_date is present on Neon.');
  } finally {
    client.release();
    await pool.end();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
