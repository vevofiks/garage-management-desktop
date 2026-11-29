/**
 * src/lib/sync.ts
 *
 * Offline-First Cloud Synchronization Engine.
 * Bidirectional sync between local SQLite and remote Neon PostgreSQL.
 * Local SQLite always serves immediate UI requests; Neon is updated when online.
 */

import db, { getSetting, setSetting } from './db';
import {
  getCloudPool,
  bootstrapCloudDatabase,
  testCloudConnection,
  resetCloudSchemaBootstrapFlag,
} from './cloud-db';
import { isCloudMigrationInProgress } from './migrate-from-cloud';
import {
  clearDeletedInvoices,
  listDeletedInvoiceIds,
  resetInvoiceIdSequence,
} from './invoice-ids';

export interface SyncResult {
  success: boolean;
  timestamp: string;
  pushedCount: number;
  pulledCount: number;
  error?: string;
  offline?: boolean;
}

let isSyncing = false;

export function getSyncStatus() {
  const lastSyncedAt = getSetting('last_synced_at', '');
  const lastSyncStatus = getSetting('last_sync_status', 'never');
  const lastSyncError = getSetting('last_sync_error', '');
  const cloudUrl =
    getSetting('cloud_database_url', '') ||
    process.env.CLOUD_DATABASE_URL ||
    process.env.DATABASE_URL ||
    '';

  let host = 'Neon Cloud';
  try {
    if (cloudUrl) {
      const parsed = new URL(cloudUrl);
      host = parsed.hostname;
    }
  } catch (_) {}

  return {
    isSyncing,
    lastSyncedAt: lastSyncedAt || null,
    status: isSyncing
      ? 'syncing'
      : (lastSyncStatus as 'synced' | 'syncing' | 'offline' | 'error' | 'never'),
    error: lastSyncError || null,
    cloudConfigured: Boolean(cloudUrl && cloudUrl.startsWith('postgres')),
    cloudUrlHost: host,
  };
}

function ensureLocalColumns() {
  const tables = [
    'customers',
    'vehicles',
    'invoices',
    'invoice_items',
    'expenses',
    'expense_categories',
    'predefined_services',
    'users',
    'settings',
  ];
  for (const table of tables) {
    try {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
      if (!cols.some((c) => c.name === 'updated_at')) {
        db.exec(`ALTER TABLE "${table}" ADD COLUMN updated_at TEXT`);
        db.exec(`UPDATE "${table}" SET updated_at = CURRENT_TIMESTAMP WHERE updated_at IS NULL`);
      }
    } catch (_) {}
  }
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function isRemoteNewer(remoteUpdatedAt: unknown, localUpdatedAt?: string | null): boolean {
  if (!remoteUpdatedAt) return !localUpdatedAt;
  if (!localUpdatedAt) return true;
  return new Date(String(remoteUpdatedAt)).getTime() > new Date(localUpdatedAt).getTime();
}

function upsertSequence(table: string, maxId: number | null) {
  if (!maxId) return;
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

type PgClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
};

/**
 * Upsert a row that has both a numeric id PK and a secondary unique key
 * (username / name). Local installs often seed the same login under a
 * different id than Neon, which previously aborted the whole sync on
 * users_username_key / *_name_key conflicts before any pull could run.
 */
async function pushUniqueKeyedRow(
  client: PgClient,
  opts: {
    table: 'users' | 'expense_categories' | 'predefined_services';
    id: number;
    uniqueColumn: 'username' | 'name';
    uniqueValue: string;
    insertSql: string;
    insertParams: unknown[];
    updateByUniqueSql: string;
    updateByUniqueParams: unknown[];
  }
): Promise<boolean> {
  const byUnique = await client.query(
    `SELECT id FROM ${opts.table} WHERE ${opts.uniqueColumn} = $1`,
    [opts.uniqueValue]
  );
  if (byUnique.rows[0]) {
    const cloudId = Number(byUnique.rows[0].id);
    if (cloudId !== Number(opts.id)) {
      await client.query(opts.updateByUniqueSql, opts.updateByUniqueParams);
      return true;
    }
  }

  const byId = await client.query(
    `SELECT id, ${opts.uniqueColumn} AS unique_value FROM ${opts.table} WHERE id = $1`,
    [opts.id]
  );
  if (byId.rows[0] && String(byId.rows[0].unique_value) !== String(opts.uniqueValue)) {
    // This production id belongs to a different natural key — don't clobber it.
    return false;
  }

  await client.query(opts.insertSql, opts.insertParams);
  return true;
}

export async function syncWithCloud(): Promise<SyncResult> {
  if (isSyncing || isCloudMigrationInProgress()) {
    return {
      success: false,
      timestamp: new Date().toISOString(),
      pushedCount: 0,
      pulledCount: 0,
      error: 'A synchronization or migration operation is already in progress.',
    };
  }

  isSyncing = true;
  const nowStr = new Date().toISOString();
  let pushedTotal = 0;
  let pulledTotal = 0;

  try {
    ensureLocalColumns();

    const health = await testCloudConnection();
    if (!health.ok) {
      setSetting('last_sync_status', 'offline');
      setSetting('last_sync_error', health.message);
      return {
        success: false,
        timestamp: nowStr,
        pushedCount: 0,
        pulledCount: 0,
        offline: true,
        error: health.message,
      };
    }

    const pool = getCloudPool();
    const client = await pool.connect();

    try {
      // Always re-check/migrate Neon columns (legacy DBs may miss service_date, etc.)
      resetCloudSchemaBootstrapFlag();
      await bootstrapCloudDatabase(client);
      await client.query('BEGIN');

      // Apply local invoice deletions to Neon first so INV numbers stay consistent
      // and a deleted INV-021 is not pulled back down after sync.
      // Tombstones are cleared only after COMMIT succeeds.
      const deletedInvoiceIds = listDeletedInvoiceIds();
      const deletedInvoiceIdSet = new Set(deletedInvoiceIds);
      if (deletedInvoiceIds.length > 0) {
        for (const invoiceId of deletedInvoiceIds) {
          await client.query('DELETE FROM invoice_items WHERE invoice_id = $1', [invoiceId]);
          await client.query('DELETE FROM invoices WHERE id = $1', [invoiceId]);
          pushedTotal++;
        }
      }

      // PUSH local SQLite -> Neon
      const localUsers = db
        .prepare('SELECT id, username, password, role, created_at, updated_at FROM users')
        .all() as any[];
      for (const u of localUsers) {
        const updatedAt = u.updated_at || u.created_at;
        const pushed = await pushUniqueKeyedRow(client, {
          table: 'users',
          id: Number(u.id),
          uniqueColumn: 'username',
          uniqueValue: u.username,
          updateByUniqueSql: `UPDATE users SET password = $1, role = $2, updated_at = $3
            WHERE username = $4
              AND (updated_at IS NULL OR $3::timestamptz >= updated_at)`,
          updateByUniqueParams: [u.password, u.role, updatedAt, u.username],
          insertSql: `INSERT INTO users (id, username, password, role, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (id) DO UPDATE SET
              username = EXCLUDED.username,
              password = EXCLUDED.password,
              role = EXCLUDED.role,
              updated_at = EXCLUDED.updated_at
            WHERE users.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= users.updated_at`,
          insertParams: [u.id, u.username, u.password, u.role, u.created_at, updatedAt],
        });
        if (pushed) pushedTotal++;
      }

      const localCategories = db
        .prepare('SELECT id, name, created_at, updated_at FROM expense_categories')
        .all() as any[];
      for (const cat of localCategories) {
        const updatedAt = cat.updated_at || cat.created_at;
        const pushed = await pushUniqueKeyedRow(client, {
          table: 'expense_categories',
          id: Number(cat.id),
          uniqueColumn: 'name',
          uniqueValue: cat.name,
          updateByUniqueSql: `UPDATE expense_categories SET updated_at = $1
            WHERE name = $2
              AND (updated_at IS NULL OR $1::timestamptz >= updated_at)`,
          updateByUniqueParams: [updatedAt, cat.name],
          insertSql: `INSERT INTO expense_categories (id, name, created_at, updated_at)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE SET
              name = EXCLUDED.name,
              updated_at = EXCLUDED.updated_at
            WHERE expense_categories.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= expense_categories.updated_at`,
          insertParams: [cat.id, cat.name, cat.created_at, updatedAt],
        });
        if (pushed) pushedTotal++;
      }

      const localServices = db
        .prepare('SELECT id, name, created_at, updated_at FROM predefined_services')
        .all() as any[];
      for (const s of localServices) {
        const updatedAt = s.updated_at || s.created_at;
        const pushed = await pushUniqueKeyedRow(client, {
          table: 'predefined_services',
          id: Number(s.id),
          uniqueColumn: 'name',
          uniqueValue: s.name,
          updateByUniqueSql: `UPDATE predefined_services SET updated_at = $1
            WHERE name = $2
              AND (updated_at IS NULL OR $1::timestamptz >= updated_at)`,
          updateByUniqueParams: [updatedAt, s.name],
          insertSql: `INSERT INTO predefined_services (id, name, created_at, updated_at)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE SET
              name = EXCLUDED.name,
              updated_at = EXCLUDED.updated_at
            WHERE predefined_services.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= predefined_services.updated_at`,
          insertParams: [s.id, s.name, s.created_at, updatedAt],
        });
        if (pushed) pushedTotal++;
      }

      const localCustomers = db
        .prepare(
          'SELECT id, name, phone, address, vehicle_number, vehicle_model, created_at, updated_at FROM customers'
        )
        .all() as any[];
      for (const c of localCustomers) {
        await client.query(
          `INSERT INTO customers (id, name, phone, address, vehicle_number, vehicle_model, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             phone = EXCLUDED.phone,
             address = EXCLUDED.address,
             vehicle_number = EXCLUDED.vehicle_number,
             vehicle_model = EXCLUDED.vehicle_model,
             updated_at = EXCLUDED.updated_at
           WHERE customers.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= customers.updated_at`,
          [
            c.id,
            c.name,
            c.phone,
            c.address,
            c.vehicle_number,
            c.vehicle_model,
            c.created_at,
            c.updated_at || c.created_at,
          ]
        );
        pushedTotal++;
      }

      const localVehicles = db
        .prepare(
          'SELECT id, customer_id, vehicle_number, vehicle_model, created_at, updated_at FROM vehicles'
        )
        .all() as any[];
      for (const v of localVehicles) {
        await client.query(
          `INSERT INTO vehicles (id, customer_id, vehicle_number, vehicle_model, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO UPDATE SET
             customer_id = EXCLUDED.customer_id,
             vehicle_number = EXCLUDED.vehicle_number,
             vehicle_model = EXCLUDED.vehicle_model,
             updated_at = EXCLUDED.updated_at
           WHERE vehicles.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= vehicles.updated_at`,
          [
            v.id,
            v.customer_id,
            v.vehicle_number,
            v.vehicle_model,
            v.created_at,
            v.updated_at || v.created_at,
          ]
        );
        pushedTotal++;
      }

      const localInvoices = db
        .prepare(
          `SELECT id, customer_id, vehicle_id, notes, total_amount, paid_amount, payment_status,
                  payment_method, payment_method_note, service_date, created_at, updated_at
           FROM invoices`
        )
        .all() as any[];
      for (const inv of localInvoices) {
        await client.query(
          `INSERT INTO invoices (
             id, customer_id, vehicle_id, notes, total_amount, paid_amount, payment_status,
             payment_method, payment_method_note, service_date, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (id) DO UPDATE SET
             customer_id = EXCLUDED.customer_id,
             vehicle_id = EXCLUDED.vehicle_id,
             notes = EXCLUDED.notes,
             total_amount = EXCLUDED.total_amount,
             paid_amount = EXCLUDED.paid_amount,
             payment_status = EXCLUDED.payment_status,
             payment_method = EXCLUDED.payment_method,
             payment_method_note = EXCLUDED.payment_method_note,
             service_date = EXCLUDED.service_date,
             updated_at = EXCLUDED.updated_at
           WHERE invoices.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= invoices.updated_at`,
          [
            inv.id,
            inv.customer_id,
            inv.vehicle_id,
            inv.notes,
            inv.total_amount,
            inv.paid_amount,
            inv.payment_status,
            inv.payment_method,
            inv.payment_method_note,
            inv.service_date,
            inv.created_at,
            inv.updated_at || inv.created_at,
          ]
        );
        pushedTotal++;
      }

      const localItems = db
        .prepare('SELECT id, invoice_id, description, type, amount, updated_at FROM invoice_items')
        .all() as any[];
      for (const itm of localItems) {
        await client.query(
          `INSERT INTO invoice_items (id, invoice_id, description, type, amount, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO UPDATE SET
             invoice_id = EXCLUDED.invoice_id,
             description = EXCLUDED.description,
             type = EXCLUDED.type,
             amount = EXCLUDED.amount,
             updated_at = EXCLUDED.updated_at
           WHERE invoice_items.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= invoice_items.updated_at`,
          [
            itm.id,
            itm.invoice_id,
            itm.description,
            itm.type,
            itm.amount,
            itm.updated_at || nowStr,
          ]
        );
        pushedTotal++;
      }

      const localExpenses = db
        .prepare(
          'SELECT id, category_id, amount, notes, date, created_at, updated_at FROM expenses'
        )
        .all() as any[];
      for (const exp of localExpenses) {
        await client.query(
          `INSERT INTO expenses (id, category_id, amount, notes, date, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO UPDATE SET
             category_id = EXCLUDED.category_id,
             amount = EXCLUDED.amount,
             notes = EXCLUDED.notes,
             date = EXCLUDED.date,
             updated_at = EXCLUDED.updated_at
           WHERE expenses.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= expenses.updated_at`,
          [
            exp.id,
            exp.category_id,
            exp.amount,
            exp.notes,
            exp.date,
            exp.created_at,
            exp.updated_at || exp.created_at,
          ]
        );
        pushedTotal++;
      }

      const localLogs = db
        .prepare('SELECT id, user_id, username, action, description, created_at FROM audit_logs')
        .all() as any[];
      for (const lg of localLogs) {
        await client.query(
          `INSERT INTO audit_logs (id, user_id, username, action, description, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [lg.id, lg.user_id, lg.username, lg.action, lg.description, lg.created_at]
        );
        pushedTotal++;
      }

      const localSettings = db
        .prepare(
          `SELECT key, value, updated_at FROM settings
           WHERE key NOT IN ('last_synced_at', 'last_sync_status', 'last_sync_error', 'last_weekly_backup_at', 'cloud_database_url')`
        )
        .all() as any[];
      for (const stg of localSettings) {
        await client.query(
          `INSERT INTO settings (key, value, updated_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_at = EXCLUDED.updated_at
           WHERE settings.updated_at IS NULL OR EXCLUDED.updated_at IS NULL OR EXCLUDED.updated_at >= settings.updated_at`,
          [stg.key, stg.value, stg.updated_at || nowStr]
        );
        pushedTotal++;
      }

      for (const tbl of [
        'users',
        'customers',
        'vehicles',
        'invoices',
        'invoice_items',
        'expenses',
        'expense_categories',
        'predefined_services',
        'audit_logs',
      ]) {
        await client.query(`
          SELECT setval(pg_get_serial_sequence('${tbl}', 'id'), COALESCE((SELECT MAX(id) FROM ${tbl}), 1), true)
          WHERE pg_get_serial_sequence('${tbl}', 'id') IS NOT NULL;
        `);
      }

      await client.query('COMMIT');
      if (deletedInvoiceIds.length > 0) {
        clearDeletedInvoices(deletedInvoiceIds);
      }

      // PULL Neon -> local SQLite (last-write-wins by updated_at)
      db.pragma('foreign_keys = OFF');

      const remoteUsers = (await client.query('SELECT * FROM users')).rows;
      const upsertUser = db.prepare(`
        INSERT INTO users (id, username, password, role, created_at, updated_at)
        VALUES (@id, @username, @password, @role, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          username = excluded.username,
          password = excluded.password,
          role = excluded.role,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const ru of remoteUsers) {
        const local = db.prepare('SELECT id, updated_at FROM users WHERE id = ?').get(ru.id) as
          | { id: number; updated_at?: string }
          | undefined;
        if (!local || isRemoteNewer(ru.updated_at, local.updated_at)) {
          const byName = db.prepare('SELECT id FROM users WHERE username = ?').get(ru.username) as
            | { id: number }
            | undefined;
          if (byName && Number(byName.id) !== Number(ru.id)) {
            // Keep the browser logged in across id remaps — move the cookie's
            // session to the production user id instead of deleting it (which
            // caused /api/sync and the rest of the app to return 401).
            db.prepare('UPDATE sessions SET user_id = ? WHERE user_id = ?').run(
              Number(ru.id),
              byName.id
            );
            db.prepare('DELETE FROM users WHERE id = ?').run(byName.id);
          }
          upsertUser.run({
            id: Number(ru.id),
            username: ru.username,
            password: ru.password,
            role: ru.role,
            created_at: toIso(ru.created_at),
            updated_at: toIso(ru.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteCategories = (await client.query('SELECT * FROM expense_categories')).rows;
      const upsertCategory = db.prepare(`
        INSERT INTO expense_categories (id, name, created_at, updated_at)
        VALUES (@id, @name, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const rc of remoteCategories) {
        const local = db
          .prepare('SELECT id, updated_at FROM expense_categories WHERE id = ?')
          .get(rc.id) as { id: number; updated_at?: string } | undefined;
        if (!local || isRemoteNewer(rc.updated_at, local.updated_at)) {
          db.prepare('DELETE FROM expense_categories WHERE name = ? AND id != ?').run(
            rc.name,
            Number(rc.id)
          );
          upsertCategory.run({
            id: Number(rc.id),
            name: rc.name,
            created_at: toIso(rc.created_at),
            updated_at: toIso(rc.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteServices = (await client.query('SELECT * FROM predefined_services')).rows;
      const upsertService = db.prepare(`
        INSERT INTO predefined_services (id, name, created_at, updated_at)
        VALUES (@id, @name, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const rs of remoteServices) {
        const local = db
          .prepare('SELECT id, updated_at FROM predefined_services WHERE id = ?')
          .get(rs.id) as { id: number; updated_at?: string } | undefined;
        if (!local || isRemoteNewer(rs.updated_at, local.updated_at)) {
          db.prepare('DELETE FROM predefined_services WHERE name = ? AND id != ?').run(
            rs.name,
            Number(rs.id)
          );
          upsertService.run({
            id: Number(rs.id),
            name: rs.name,
            created_at: toIso(rs.created_at),
            updated_at: toIso(rs.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteCustomers = (await client.query('SELECT * FROM customers')).rows;
      const upsertCustomer = db.prepare(`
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
      for (const rc of remoteCustomers) {
        const local = db.prepare('SELECT id, updated_at FROM customers WHERE id = ?').get(rc.id) as
          | { id: number; updated_at?: string }
          | undefined;
        if (!local || isRemoteNewer(rc.updated_at, local.updated_at)) {
          upsertCustomer.run({
            id: Number(rc.id),
            name: rc.name,
            phone: rc.phone,
            address: rc.address,
            vehicle_number: rc.vehicle_number,
            vehicle_model: rc.vehicle_model,
            created_at: toIso(rc.created_at),
            updated_at: toIso(rc.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteVehicles = (await client.query('SELECT * FROM vehicles')).rows;
      const upsertVehicle = db.prepare(`
        INSERT INTO vehicles (id, customer_id, vehicle_number, vehicle_model, created_at, updated_at)
        VALUES (@id, @customer_id, @vehicle_number, @vehicle_model, @created_at, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          vehicle_number = excluded.vehicle_number,
          vehicle_model = excluded.vehicle_model,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `);
      for (const rv of remoteVehicles) {
        const local = db.prepare('SELECT id, updated_at FROM vehicles WHERE id = ?').get(rv.id) as
          | { id: number; updated_at?: string }
          | undefined;
        if (!local || isRemoteNewer(rv.updated_at, local.updated_at)) {
          upsertVehicle.run({
            id: Number(rv.id),
            customer_id: Number(rv.customer_id),
            vehicle_number: rv.vehicle_number,
            vehicle_model: rv.vehicle_model,
            created_at: toIso(rv.created_at),
            updated_at: toIso(rv.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteInvoices = (await client.query('SELECT * FROM invoices')).rows;
      const upsertInvoice = db.prepare(`
        INSERT INTO invoices (
          id, customer_id, vehicle_id, notes, total_amount, paid_amount, payment_status,
          payment_method, payment_method_note, service_date, created_at, updated_at
        ) VALUES (
          @id, @customer_id, @vehicle_id, @notes, @total_amount, @paid_amount, @payment_status,
          @payment_method, @payment_method_note, @service_date, @created_at, @updated_at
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
      for (const ri of remoteInvoices) {
        const remoteId = Number(ri.id);
        // Skip IDs deleted locally in this sync cycle (already removed from Neon).
        if (deletedInvoiceIdSet.has(remoteId) && !db.prepare('SELECT id FROM invoices WHERE id = ?').get(remoteId)) {
          continue;
        }
        const local = db.prepare('SELECT id, updated_at FROM invoices WHERE id = ?').get(remoteId) as
          | { id: number; updated_at?: string }
          | undefined;
        if (!local || isRemoteNewer(ri.updated_at, local.updated_at)) {
          upsertInvoice.run({
            id: remoteId,
            customer_id: Number(ri.customer_id),
            vehicle_id: ri.vehicle_id ? Number(ri.vehicle_id) : null,
            notes: ri.notes,
            total_amount: Number(ri.total_amount),
            paid_amount: Number(ri.paid_amount),
            payment_status: ri.payment_status,
            payment_method: ri.payment_method,
            payment_method_note: ri.payment_method_note,
            service_date: ri.service_date,
            created_at: toIso(ri.created_at),
            updated_at: toIso(ri.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteItems = (await client.query('SELECT * FROM invoice_items')).rows;
      const upsertItem = db.prepare(`
        INSERT INTO invoice_items (id, invoice_id, description, type, amount, updated_at)
        VALUES (@id, @invoice_id, @description, @type, @amount, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          invoice_id = excluded.invoice_id,
          description = excluded.description,
          type = excluded.type,
          amount = excluded.amount,
          updated_at = excluded.updated_at
      `);
      for (const ri of remoteItems) {
        const invoiceId = Number(ri.invoice_id);
        if (!db.prepare('SELECT id FROM invoices WHERE id = ?').get(invoiceId)) {
          continue;
        }
        const local = db
          .prepare('SELECT id, updated_at FROM invoice_items WHERE id = ?')
          .get(ri.id) as { id: number; updated_at?: string } | undefined;
        if (!local || isRemoteNewer(ri.updated_at, local.updated_at)) {
          let type = String(ri.type ?? 'labor');
          if (type === 'tax') type = 'labor';
          upsertItem.run({
            id: Number(ri.id),
            invoice_id: invoiceId,
            description: ri.description,
            type,
            amount: Number(ri.amount),
            updated_at: toIso(ri.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteExpenses = (await client.query('SELECT * FROM expenses')).rows;
      const upsertExpense = db.prepare(`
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
      for (const re of remoteExpenses) {
        const local = db.prepare('SELECT id, updated_at FROM expenses WHERE id = ?').get(re.id) as
          | { id: number; updated_at?: string }
          | undefined;
        if (!local || isRemoteNewer(re.updated_at, local.updated_at)) {
          upsertExpense.run({
            id: Number(re.id),
            category_id: re.category_id == null ? null : Number(re.category_id),
            amount: Number(re.amount),
            notes: re.notes,
            date: re.date,
            created_at: toIso(re.created_at),
            updated_at: toIso(re.updated_at),
          });
          pulledTotal++;
        }
      }

      const remoteLogs = (await client.query('SELECT * FROM audit_logs')).rows;
      const upsertLog = db.prepare(`
        INSERT INTO audit_logs (id, user_id, username, action, description, created_at)
        VALUES (@id, @user_id, @username, @action, @description, @created_at)
        ON CONFLICT(id) DO NOTHING
      `);
      for (const rl of remoteLogs) {
        const local = db.prepare('SELECT id FROM audit_logs WHERE id = ?').get(rl.id);
        if (!local) {
          upsertLog.run({
            id: Number(rl.id),
            user_id: rl.user_id == null ? null : Number(rl.user_id),
            username: rl.username,
            action: rl.action,
            description: rl.description,
            created_at: toIso(rl.created_at),
          });
          pulledTotal++;
        }
      }

      const remoteSettings = (await client.query('SELECT * FROM settings')).rows;
      const skipSettings = new Set([
        'last_synced_at',
        'last_sync_status',
        'last_sync_error',
        'last_weekly_backup_at',
        'cloud_database_url',
      ]);
      const upsertSetting = db.prepare(`
        INSERT INTO settings (key, value, updated_at)
        VALUES (@key, @value, @updated_at)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `);
      for (const rs of remoteSettings) {
        if (skipSettings.has(rs.key)) continue;
        const local = db.prepare('SELECT key, updated_at FROM settings WHERE key = ?').get(rs.key) as
          | { key: string; updated_at?: string }
          | undefined;
        if (!local || isRemoteNewer(rs.updated_at, local.updated_at)) {
          upsertSetting.run({
            key: rs.key,
            value: String(rs.value ?? ''),
            updated_at: toIso(rs.updated_at),
          });
          pulledTotal++;
        }
      }

      for (const table of [
        'users',
        'customers',
        'vehicles',
        'invoices',
        'invoice_items',
        'expenses',
        'expense_categories',
        'predefined_services',
        'audit_logs',
      ]) {
        const maxRow = db.prepare(`SELECT MAX(id) as max_id FROM ${table}`).get() as {
          max_id: number | null;
        };
        upsertSequence(table, maxRow.max_id);
      }
      // Keep INV numbering contiguous after sync (reuse gaps on next create).
      resetInvoiceIdSequence();

      db.pragma('foreign_keys = ON');

      setSetting('last_synced_at', nowStr);
      setSetting('last_sync_status', 'synced');
      setSetting('last_sync_error', '');

      return {
        success: true,
        timestamp: nowStr,
        pushedCount: pushedTotal,
        pulledCount: pulledTotal,
      };
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch(() => {});
      try {
        db.pragma('foreign_keys = ON');
      } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[SYNC ERROR]:', errMsg);
    if (/does not exist|undefined column/i.test(errMsg)) {
      resetCloudSchemaBootstrapFlag();
    }
    setSetting('last_sync_status', 'error');
    setSetting('last_sync_error', errMsg);
    return {
      success: false,
      timestamp: nowStr,
      pushedCount: pushedTotal,
      pulledCount: pulledTotal,
      error: errMsg,
    };
  } finally {
    isSyncing = false;
  }
}
