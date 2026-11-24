/**
 * One-way migration: Neon PostgreSQL -> local SQLite.
 * Does NOT push local rows back to Neon (safe for first recovery).
 *
 * Usage: node scripts/pull-from-neon.js
 */
const path = require('path');
const fs = require('fs');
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

const CLOUD_URL =
  process.env.CLOUD_DATABASE_URL ||
  process.env.DATABASE_URL ||
  '';

if (!CLOUD_URL.startsWith('postgres')) {
  console.error('Set DATABASE_URL (or CLOUD_DATABASE_URL) to a postgresql:// connection string in .env');
  process.exit(1);
}

function getSqlite() {
  // Prefer node:sqlite — better-sqlite3 often lacks native bindings for the current Node ABI.
  try {
    const { DatabaseSync } = require('node:sqlite');
    return class BetterSqliteCompat {
      constructor(dbPath) {
        this._db = new DatabaseSync(dbPath);
      }
      exec(sql) {
        this._db.exec(sql);
      }
      prepare(sql) {
        const stmt = this._db.prepare(sql);
        return {
          all: (...params) => stmt.all(...params),
          get: (...params) => stmt.get(...params),
          run: (...params) => {
            const info = stmt.run(...params);
            return {
              changes: info?.changes ?? 0,
              lastInsertRowid: info?.lastInsertRowid ?? 0,
            };
          },
        };
      }
      pragma(p) {
        this._db.exec(`PRAGMA ${p}`);
      }
      transaction(fn) {
        return (...args) => {
          this._db.exec('BEGIN');
          try {
            const result = fn(...args);
            this._db.exec('COMMIT');
            return result;
          } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
          }
        };
      }
      close() {
        this._db.close();
      }
    };
  } catch (nodeSqliteErr) {
    try {
      return require('better-sqlite3');
    } catch (betterErr) {
      console.error('Neither node:sqlite nor better-sqlite3 is available.');
      console.error('node:sqlite:', nodeSqliteErr.message);
      console.error('better-sqlite3:', betterErr.message);
      process.exit(1);
    }
  }
}

function toText(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function toNumber(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function ensureUpdatedAt(db, table) {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
  if (!cols.some((c) => c.name === 'updated_at')) {
    db.exec(`ALTER TABLE "${table}" ADD COLUMN updated_at TEXT`);
  }
}

function upsertSequence(db, table, maxId) {
  if (!maxId) return;
  try {
    db.prepare(
      "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq"
    ).run(table, maxId);
  } catch (_) {
    // sqlite_sequence may not exist until an AUTOINCREMENT insert happens
    try {
      db.exec('CREATE TABLE IF NOT EXISTS sqlite_sequence(name TEXT PRIMARY KEY, seq INTEGER)');
      db.prepare(
        "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq"
      ).run(table, maxId);
    } catch (__) {}
  }
}

function bootstrapLocalSchema(db) {
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'staff')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT,
      address TEXT,
      vehicle_number TEXT,
      vehicle_model TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      vehicle_number TEXT,
      vehicle_model TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS predefined_services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS expense_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      vehicle_id INTEGER REFERENCES vehicles(id),
      notes TEXT,
      total_amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      payment_status TEXT NOT NULL DEFAULT 'unpaid',
      payment_method TEXT NOT NULL DEFAULT 'cash',
      payment_method_note TEXT,
      service_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS invoice_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      type TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER REFERENCES expense_categories(id),
      amount REAL NOT NULL,
      notes TEXT,
      date TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT
    );
  `);

  for (const table of [
    'users',
    'customers',
    'vehicles',
    'predefined_services',
    'expense_categories',
    'invoices',
    'invoice_items',
    'expenses',
    'settings',
  ]) {
    ensureUpdatedAt(db, table);
  }
}

async function tableExists(client, table) {
  const res = await client.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  );
  return res.rowCount > 0;
}

async function countOrZero(client, table) {
  if (!(await tableExists(client, table))) return 0;
  const res = await client.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
  return res.rows[0].count;
}

async function fetchAll(client, table) {
  if (!(await tableExists(client, table))) return [];
  const res = await client.query(`SELECT * FROM ${table} ORDER BY 1`);
  return res.rows;
}

async function main() {
  const Database = getSqlite();
  const dataDir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  const localPath = path.join(dataDir, 'garage.db');

  console.log('Local SQLite:', localPath);
  console.log('Cloud host:', new URL(CLOUD_URL).hostname);

  const pool = new Pool({
    connectionString: CLOUD_URL,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
  });

  const client = await pool.connect();
  const db = new Database(localPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = OFF');
  bootstrapLocalSchema(db);

  try {
    const remoteCounts = {};
    for (const table of [
      'users',
      'customers',
      'vehicles',
      'predefined_services',
      'expense_categories',
      'invoices',
      'invoice_items',
      'expenses',
      'audit_logs',
      'settings',
    ]) {
      remoteCounts[table] = await countOrZero(client, table);
    }
    console.log('Neon row counts:', remoteCounts);

    // Clear business data in FK-safe order (seed categories/services replaced by Neon IDs)
    db.exec(`
      DELETE FROM invoice_items;
      DELETE FROM invoices;
      DELETE FROM expenses;
      DELETE FROM vehicles;
      DELETE FROM customers;
      DELETE FROM audit_logs;
      DELETE FROM predefined_services;
      DELETE FROM expense_categories;
    `);

    const pulled = {
      users: 0,
      customers: 0,
      vehicles: 0,
      predefined_services: 0,
      expense_categories: 0,
      invoices: 0,
      invoice_items: 0,
      expenses: 0,
      audit_logs: 0,
      settings: 0,
    };

    // Users
    {
      const rows = await fetchAll(client, 'users');
      const stmt = db.prepare(`
        INSERT INTO users (id, username, password, role, created_at, updated_at)
        VALUES (@id, @username, @password, @role, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          username = excluded.username,
          password = excluded.password,
          role = excluded.role,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      const byUsername = db.prepare('SELECT id FROM users WHERE username = ?');
      for (const row of rows) {
        const existing = byUsername.get(row.username);
        if (existing && Number(existing.id) !== Number(row.id)) {
          // Avoid UNIQUE(username) clash with a local seed admin on a different id
          db.prepare('DELETE FROM users WHERE id = ?').run(existing.id);
        }
        stmt.run({
          id: Number(row.id),
          username: row.username,
          password: row.password,
          role: row.role,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.users++;
      }
      upsertSequence(db, 'users', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Expense categories (before expenses)
    {
      const rows = await fetchAll(client, 'expense_categories');
      const stmt = db.prepare(`
        INSERT INTO expense_categories (id, name, created_at, updated_at)
        VALUES (@id, @name, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        // Also clear name conflicts from seed rows with different ids
        db.prepare('DELETE FROM expense_categories WHERE name = ? AND id != ?').run(row.name, Number(row.id));
        stmt.run({
          id: Number(row.id),
          name: row.name,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.expense_categories++;
      }
      upsertSequence(db, 'expense_categories', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Predefined services
    {
      const rows = await fetchAll(client, 'predefined_services');
      const stmt = db.prepare(`
        INSERT INTO predefined_services (id, name, created_at, updated_at)
        VALUES (@id, @name, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        db.prepare('DELETE FROM predefined_services WHERE name = ? AND id != ?').run(row.name, Number(row.id));
        stmt.run({
          id: Number(row.id),
          name: row.name,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.predefined_services++;
      }
      upsertSequence(db, 'predefined_services', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Customers
    {
      const rows = await fetchAll(client, 'customers');
      const stmt = db.prepare(`
        INSERT INTO customers (id, name, phone, address, vehicle_number, vehicle_model, created_at, updated_at)
        VALUES (@id, @name, @phone, @address, @vehicle_number, @vehicle_model, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          phone = excluded.phone,
          address = excluded.address,
          vehicle_number = excluded.vehicle_number,
          vehicle_model = excluded.vehicle_model,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        stmt.run({
          id: Number(row.id),
          name: row.name,
          phone: row.phone,
          address: row.address,
          vehicle_number: row.vehicle_number,
          vehicle_model: row.vehicle_model,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.customers++;
      }
      upsertSequence(db, 'customers', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Vehicles
    {
      const rows = await fetchAll(client, 'vehicles');
      const stmt = db.prepare(`
        INSERT INTO vehicles (id, customer_id, vehicle_number, vehicle_model, created_at, updated_at)
        VALUES (@id, @customer_id, @vehicle_number, @vehicle_model, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          vehicle_number = excluded.vehicle_number,
          vehicle_model = excluded.vehicle_model,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        stmt.run({
          id: Number(row.id),
          customer_id: Number(row.customer_id),
          vehicle_number: row.vehicle_number,
          vehicle_model: row.vehicle_model,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.vehicles++;
      }
      upsertSequence(db, 'vehicles', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Invoices
    {
      const rows = await fetchAll(client, 'invoices');
      const stmt = db.prepare(`
        INSERT INTO invoices (
          id, customer_id, vehicle_id, notes, total_amount, paid_amount,
          payment_status, payment_method, payment_method_note, service_date, created_at, updated_at
        ) VALUES (
          @id, @customer_id, @vehicle_id, @notes, @total_amount, @paid_amount,
          @payment_status, @payment_method, @payment_method_note, @service_date, @created_at, @updated_at
        )
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          vehicle_id = excluded.vehicle_id,
          notes = excluded.notes,
          total_amount = excluded.total_amount,
          paid_amount = excluded.paid_amount,
          payment_status = excluded.payment_status,
          payment_method = excluded.payment_method,
          payment_method_note = excluded.payment_method_note,
          service_date = excluded.service_date,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        stmt.run({
          id: Number(row.id),
          customer_id: Number(row.customer_id),
          vehicle_id: row.vehicle_id == null ? null : Number(row.vehicle_id),
          notes: row.notes,
          total_amount: toNumber(row.total_amount),
          paid_amount: toNumber(row.paid_amount),
          payment_status: row.payment_status || 'unpaid',
          payment_method: row.payment_method || 'cash',
          payment_method_note: row.payment_method_note,
          service_date: row.service_date,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.invoices++;
      }
      upsertSequence(db, 'invoices', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Invoice items
    {
      const rows = await fetchAll(client, 'invoice_items');
      const stmt = db.prepare(`
        INSERT INTO invoice_items (id, invoice_id, description, type, amount, updated_at)
        VALUES (@id, @invoice_id, @description, @type, @amount, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          invoice_id = excluded.invoice_id,
          description = excluded.description,
          type = excluded.type,
          amount = excluded.amount,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        let type = row.type;
        if (type === 'tax') type = 'labor';
        stmt.run({
          id: Number(row.id),
          invoice_id: Number(row.invoice_id),
          description: row.description,
          type,
          amount: toNumber(row.amount),
          updated_at: toText(row.updated_at),
        });
        pulled.invoice_items++;
      }
      upsertSequence(db, 'invoice_items', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Expenses
    {
      const rows = await fetchAll(client, 'expenses');
      const stmt = db.prepare(`
        INSERT INTO expenses (id, category_id, amount, notes, date, created_at, updated_at)
        VALUES (@id, @category_id, @amount, @notes, @date, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          category_id = excluded.category_id,
          amount = excluded.amount,
          notes = excluded.notes,
          date = excluded.date,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        stmt.run({
          id: Number(row.id),
          category_id: row.category_id == null ? null : Number(row.category_id),
          amount: toNumber(row.amount),
          notes: row.notes,
          date: row.date,
          created_at: toText(row.created_at),
          updated_at: toText(row.updated_at),
        });
        pulled.expenses++;
      }
      upsertSequence(db, 'expenses', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Audit logs
    {
      const rows = await fetchAll(client, 'audit_logs');
      const stmt = db.prepare(`
        INSERT INTO audit_logs (id, user_id, username, action, description, created_at)
        VALUES (@id, @user_id, @username, @action, @description, @created_at)
        ON CONFLICT(id) DO UPDATE SET
          user_id = excluded.user_id,
          username = excluded.username,
          action = excluded.action,
          description = excluded.description,
          created_at = excluded.created_at
      `);
      for (const row of rows) {
        stmt.run({
          id: Number(row.id),
          user_id: row.user_id == null ? null : Number(row.user_id),
          username: row.username,
          action: row.action,
          description: row.description,
          created_at: toText(row.created_at),
        });
        pulled.audit_logs++;
      }
      upsertSequence(db, 'audit_logs', Math.max(0, ...rows.map((r) => Number(r.id))));
    }

    // Settings (skip local sync counters)
    {
      const rows = await fetchAll(client, 'settings');
      const skip = new Set([
        'last_synced_at',
        'last_sync_status',
        'last_sync_error',
        'last_weekly_backup_at',
        'cloud_database_url',
      ]);
      const stmt = db.prepare(`
        INSERT INTO settings (key, value, updated_at)
        VALUES (@key, @value, @updated_at)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `);
      for (const row of rows) {
        if (skip.has(row.key)) continue;
        stmt.run({
          key: row.key,
          value: String(row.value ?? ''),
          updated_at: toText(row.updated_at),
        });
        pulled.settings++;
      }
    }

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('last_synced_at', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(now, now);
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('last_sync_status', 'synced', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(now);
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('last_sync_error', '', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(now);
    db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('cloud_database_url', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(CLOUD_URL, now);

    db.pragma('foreign_keys = ON');

    const localCounts = {};
    for (const table of Object.keys(pulled)) {
      localCounts[table] = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
    }

    console.log('Pulled into SQLite:', pulled);
    console.log('Local row counts after migrate:', localCounts);
    console.log('Done. Local DB is ready for this device.');
    console.log('On another device: set the same DATABASE_URL, run this script (or Sync Now), and the garage data is recoverable.');
  } finally {
    client.release();
    await pool.end();
    if (typeof db.close === 'function') db.close();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
