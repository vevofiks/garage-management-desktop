/**
 * One-way migration: Neon PostgreSQL -> local SQLite.
 * Replaces local business data with the cloud copy. Does not push local rows to Neon.
 */

import type { PoolClient } from 'pg';
import db, { setSetting } from './db';
import { getCloudDatabaseUrl, getCloudPool, testCloudConnection } from './cloud-db';
import { resetInvoiceIdSequence } from './invoice-ids';

export type MigrateTableCounts = {
  users: number;
  customers: number;
  vehicles: number;
  predefined_services: number;
  expense_categories: number;
  invoices: number;
  invoice_items: number;
  expenses: number;
  audit_logs: number;
  settings: number;
};

export type MigrateFromCloudResult = {
  success: boolean;
  timestamp: string;
  pulled: MigrateTableCounts;
  remoteCounts: MigrateTableCounts;
  error?: string;
  offline?: boolean;
};

const TABLES = [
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
] as const;

let isMigrating = false;

export function isCloudMigrationInProgress() {
  return isMigrating;
}

function emptyCounts(): MigrateTableCounts {
  return {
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
}

function toText(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toNumber(value: unknown, fallback = 0): number {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function ensureUpdatedAt(table: string) {
  try {
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
    if (!cols.some((c) => c.name === 'updated_at')) {
      db.exec(`ALTER TABLE "${table}" ADD COLUMN updated_at TEXT`);
    }
  } catch (_) {}
}

function upsertSequence(table: string, maxId: number) {
  if (!maxId || !Number.isFinite(maxId)) return;
  try {
    db.prepare(
      "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq"
    ).run(table, maxId);
  } catch (_) {
    try {
      db.exec('CREATE TABLE IF NOT EXISTS sqlite_sequence(name TEXT PRIMARY KEY, seq INTEGER)');
      db.prepare(
        "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq"
      ).run(table, maxId);
    } catch (__) {}
  }
}

function maxId(rows: { id?: unknown }[]): number {
  if (rows.length === 0) return 0;
  return Math.max(...rows.map((r) => Number(r.id) || 0));
}

async function tableExists(client: PoolClient, table: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  );
  return (res.rowCount ?? 0) > 0;
}

async function countOrZero(client: PoolClient, table: string): Promise<number> {
  if (!(await tableExists(client, table))) return 0;
  const res = await client.query(`SELECT COUNT(*)::int AS count FROM ${table}`);
  return res.rows[0]?.count ?? 0;
}

async function fetchAll(client: PoolClient, table: string): Promise<Record<string, unknown>[]> {
  if (!(await tableExists(client, table))) return [];
  const res = await client.query(`SELECT * FROM ${table} ORDER BY 1`);
  return res.rows as Record<string, unknown>[];
}

export async function migrateFromCloud(): Promise<MigrateFromCloudResult> {
  const timestamp = new Date().toISOString();
  const pulled = emptyCounts();
  const remoteCounts = emptyCounts();

  if (isMigrating) {
    return {
      success: false,
      timestamp,
      pulled,
      remoteCounts,
      error: 'A cloud migration is already in progress.',
    };
  }

  isMigrating = true;

  try {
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
      ensureUpdatedAt(table);
    }

    const health = await testCloudConnection();
    if (!health.ok) {
      setSetting('last_sync_status', 'offline');
      setSetting('last_sync_error', health.message);
      return {
        success: false,
        timestamp,
        pulled,
        remoteCounts,
        offline: true,
        error: health.message,
      };
    }

    const pool = getCloudPool();
    const client = await pool.connect();

    try {
      for (const table of TABLES) {
        remoteCounts[table] = await countOrZero(client, table);
      }

      db.pragma('foreign_keys = OFF');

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
          const existing = byUsername.get(row.username) as { id: number } | undefined;
          if (existing && Number(existing.id) !== Number(row.id)) {
            db.prepare('UPDATE sessions SET user_id = ? WHERE user_id = ?').run(
              Number(row.id),
              existing.id
            );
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
        upsertSequence('users', maxId(rows));
      }

      // Expense categories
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
          db.prepare('DELETE FROM expense_categories WHERE name = ? AND id != ?').run(
            row.name,
            Number(row.id)
          );
          stmt.run({
            id: Number(row.id),
            name: row.name,
            created_at: toText(row.created_at),
            updated_at: toText(row.updated_at),
          });
          pulled.expense_categories++;
        }
        upsertSequence('expense_categories', maxId(rows));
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
          db.prepare('DELETE FROM predefined_services WHERE name = ? AND id != ?').run(
            row.name,
            Number(row.id)
          );
          stmt.run({
            id: Number(row.id),
            name: row.name,
            created_at: toText(row.created_at),
            updated_at: toText(row.updated_at),
          });
          pulled.predefined_services++;
        }
        upsertSequence('predefined_services', maxId(rows));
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
        upsertSequence('customers', maxId(rows));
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
        upsertSequence('vehicles', maxId(rows));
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
            payment_status: (row.payment_status as string) || 'unpaid',
            payment_method: (row.payment_method as string) || 'cash',
            payment_method_note: row.payment_method_note,
            service_date: row.service_date,
            created_at: toText(row.created_at),
            updated_at: toText(row.updated_at),
          });
          pulled.invoices++;
        }
        upsertSequence('invoices', maxId(rows));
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
          let type = String(row.type ?? 'labor');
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
        upsertSequence('invoice_items', maxId(rows));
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
        upsertSequence('expenses', maxId(rows));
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
        upsertSequence('audit_logs', maxId(rows));
      }

      // Settings (keep local sync/cloud config keys)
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
          const key = String(row.key ?? '');
          if (!key || skip.has(key)) continue;
          stmt.run({
            key,
            value: String(row.value ?? ''),
            updated_at: toText(row.updated_at),
          });
          pulled.settings++;
        }
      }

      resetInvoiceIdSequence();

      const now = new Date().toISOString();
      setSetting('last_synced_at', now);
      setSetting('last_sync_status', 'synced');
      setSetting('last_sync_error', '');
      setSetting('cloud_database_url', getCloudDatabaseUrl());

      db.pragma('foreign_keys = ON');

      return {
        success: true,
        timestamp: now,
        pulled,
        remoteCounts,
      };
    } finally {
      client.release();
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[MIGRATE FROM CLOUD ERROR]:', errMsg);
    try {
      db.pragma('foreign_keys = ON');
    } catch (_) {}
    setSetting('last_sync_status', 'error');
    setSetting('last_sync_error', errMsg);
    return {
      success: false,
      timestamp,
      pulled,
      remoteCounts,
      error: errMsg,
    };
  } finally {
    isMigrating = false;
  }
}
