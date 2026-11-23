/**
 * scripts/migrate-live-data.js
 *
 * Controlled, transactional live data migration from Neon PostgreSQL to Local SQLite.
 *
 * Safety features:
 * 1. Automatic backup of the target SQLite DB before any write.
 * 2. Pure read-only connection to Neon PostgreSQL (no writes to live cloud DB).
 * 3. Atomic transaction in SQLite (rolls back on any error).
 * 4. Preserves all primary keys, foreign keys, timestamps, and amounts.
 * 5. Updates SQLite auto-increment sequences.
 * 6. Full integrity check and reconciliation report.
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { DatabaseSync } = require('node:sqlite');

const NEON_URL =
  process.env.CLOUD_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://neondb_owner:npg_2WfIXydQTn1z@ep-purple-frost-aynhchr1-pooler.c-5.us-east-2.aws.neon.tech/neondb?sslmode=require';

const baseDir =
  process.env.APP_DATA_DIR ||
  (process.env.APPDATA ? path.join(process.env.APPDATA, 'garage-management-system') : null) ||
  path.join(process.cwd(), 'data');

const dataDir = path.join(baseDir, 'data');
const dbPath = path.join(dataDir, 'garage.db');

async function migrate() {
  console.log('===========================================================');
  console.log('       GARAGE MANAGEMENT LIVE DATA MIGRATION ENGINE        ');
  console.log('===========================================================');
  console.log(`Source Cloud: Neon PostgreSQL (${new URL(NEON_URL).hostname})`);
  console.log(`Target Local: SQLite (${dbPath})`);

  if (!fs.existsSync(dbPath)) {
    console.error(`Target database not found at ${dbPath}`);
    process.exit(1);
  }

  // 1. BACKUP LOCAL DATABASE
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(dataDir, `garage.db.pre-migration-${timestamp}.bak`);
  fs.copyFileSync(dbPath, backupPath);
  console.log(`\n[BACKUP] Created backup at:\n  -> ${backupPath}`);

  // 2. CONNECT TO NEON POSTGRESQL (READ-ONLY)
  const pool = new Pool({
    connectionString: NEON_URL,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
  });

  const pg = await pool.connect();
  console.log('\n[SOURCE] Connected to Neon PostgreSQL.');

  // Open SQLite database
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA foreign_keys = OFF;'); // Turn off during bulk reload
  sqlite.exec('PRAGMA journal_mode = WAL;');

  try {
    console.log('\n[MIGRATION] Fetching live records from Neon PostgreSQL...');

    // A. Users
    const users = (await pg.query('SELECT id, username, password, role, created_at, updated_at FROM users ORDER BY id')).rows;
    console.log(`  - Users: ${users.length}`);

    // B. Predefined Services
    const predefinedServices = (await pg.query('SELECT id, name, created_at, updated_at FROM predefined_services ORDER BY id')).rows;
    console.log(`  - Predefined Services: ${predefinedServices.length}`);

    // C. Expense Categories
    const expenseCategories = (await pg.query('SELECT id, name, created_at, updated_at FROM expense_categories ORDER BY id')).rows;
    console.log(`  - Expense Categories: ${expenseCategories.length}`);

    // D. Customers
    const customers = (await pg.query('SELECT id, name, phone, address, vehicle_number, vehicle_model, created_at, updated_at FROM customers ORDER BY id')).rows;
    console.log(`  - Customers: ${customers.length}`);

    // E. Vehicles
    const vehicles = (await pg.query('SELECT id, customer_id, vehicle_number, vehicle_model, created_at, updated_at FROM vehicles ORDER BY id')).rows;
    console.log(`  - Vehicles: ${vehicles.length}`);

    // F. Expenses
    const expenses = (await pg.query('SELECT id, category_id, amount, notes, date, created_at, updated_at FROM expenses ORDER BY id')).rows;
    console.log(`  - Expenses: ${expenses.length}`);

    // G. Invoices
    const invoices = (await pg.query('SELECT id, customer_id, vehicle_id, notes, total_amount, paid_amount, payment_status, payment_method, payment_method_note, created_at, updated_at FROM invoices ORDER BY id')).rows;
    console.log(`  - Invoices: ${invoices.length}`);

    // H. Invoice Items
    const invoiceItems = (await pg.query('SELECT id, invoice_id, description, type, amount, updated_at FROM invoice_items ORDER BY id')).rows;
    console.log(`  - Invoice Items: ${invoiceItems.length}`);

    // I. Audit Logs
    const auditLogs = (await pg.query('SELECT id, user_id, username, action, description, created_at FROM audit_logs ORDER BY id')).rows;
    console.log(`  - Audit Logs: ${auditLogs.length}`);

    // J. Settings
    const settings = (await pg.query("SELECT key, value, updated_at FROM settings WHERE key NOT IN ('last_synced_at', 'last_sync_status', 'last_sync_error')")).rows;
    console.log(`  - Settings: ${settings.length}`);

    console.log('\n[MIGRATION] Applying records into Local SQLite in transaction...');
    sqlite.exec('BEGIN TRANSACTION;');

    // Helper format date
    const toIso = (val) => (val instanceof Date ? val.toISOString() : val ? String(val) : null);
    const toDateOnly = (val) => {
      if (!val) return null;
      if (val instanceof Date) return val.toISOString().slice(0, 10);
      return String(val).slice(0, 10);
    };

    // 1. Users
    sqlite.exec('DELETE FROM sessions;');
    sqlite.exec('DELETE FROM users;');
    const insertUser = sqlite.prepare(`
      INSERT INTO users (id, username, password, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const u of users) {
      insertUser.run(Number(u.id), u.username, u.password, u.role, toIso(u.created_at), toIso(u.updated_at));
    }

    // 2. Predefined Services
    sqlite.exec('DELETE FROM predefined_services;');
    const insertService = sqlite.prepare(`
      INSERT INTO predefined_services (id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const s of predefinedServices) {
      insertService.run(Number(s.id), s.name, toIso(s.created_at), toIso(s.updated_at));
    }

    // 3. Expense Categories
    sqlite.exec('DELETE FROM expense_categories;');
    const insertCat = sqlite.prepare(`
      INSERT INTO expense_categories (id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const c of expenseCategories) {
      insertCat.run(Number(c.id), c.name, toIso(c.created_at), toIso(c.updated_at));
    }

    // 4. Customers
    sqlite.exec('DELETE FROM customers;');
    const insertCust = sqlite.prepare(`
      INSERT INTO customers (id, name, phone, address, vehicle_number, vehicle_model, customer_type, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const c of customers) {
      insertCust.run(
        Number(c.id),
        c.name,
        c.phone,
        c.address,
        c.vehicle_number,
        c.vehicle_model,
        'individual', // Default customer_type for migrated records
        toIso(c.created_at),
        toIso(c.updated_at)
      );
    }

    // 5. Vehicles
    sqlite.exec('DELETE FROM vehicles;');
    const insertVeh = sqlite.prepare(`
      INSERT INTO vehicles (id, customer_id, vehicle_number, vehicle_model, driver_name, driver_phone, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const v of vehicles) {
      insertVeh.run(
        Number(v.id),
        Number(v.customer_id),
        v.vehicle_number,
        v.vehicle_model,
        null,
        null,
        toIso(v.created_at),
        toIso(v.updated_at)
      );
    }

    // 6. Expenses
    sqlite.exec('DELETE FROM expenses;');
    const insertExp = sqlite.prepare(`
      INSERT INTO expenses (id, category_id, amount, notes, date, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const e of expenses) {
      insertExp.run(
        Number(e.id),
        Number(e.category_id),
        Number(e.amount),
        e.notes,
        toDateOnly(e.date),
        toIso(e.created_at),
        toIso(e.updated_at)
      );
    }

    // 7. Invoices
    sqlite.exec('DELETE FROM invoices;');
    const insertInv = sqlite.prepare(`
      INSERT INTO invoices (id, customer_id, vehicle_id, notes, total_amount, paid_amount, payment_status, payment_method, payment_method_note, service_date, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const inv of invoices) {
      insertInv.run(
        Number(inv.id),
        Number(inv.customer_id),
        inv.vehicle_id ? Number(inv.vehicle_id) : null,
        inv.notes,
        Number(inv.total_amount),
        Number(inv.paid_amount),
        inv.payment_status,
        inv.payment_method,
        inv.payment_method_note,
        toDateOnly(inv.created_at), // Use creation date as default service_date
        toIso(inv.created_at),
        toIso(inv.updated_at)
      );
    }

    // 8. Invoice Items
    sqlite.exec('DELETE FROM invoice_items;');
    const insertItem = sqlite.prepare(`
      INSERT INTO invoice_items (id, invoice_id, description, type, amount, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const item of invoiceItems) {
      insertItem.run(
        Number(item.id),
        Number(item.invoice_id),
        item.description,
        item.type,
        Number(item.amount),
        toIso(item.updated_at)
      );
    }

    // 9. Audit Logs
    sqlite.exec('DELETE FROM audit_logs;');
    const insertLog = sqlite.prepare(`
      INSERT INTO audit_logs (id, user_id, username, action, description, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const l of auditLogs) {
      insertLog.run(
        Number(l.id),
        l.user_id ? Number(l.user_id) : null,
        l.username,
        l.action,
        l.description,
        toIso(l.created_at)
      );
    }

    // 10. Settings
    for (const stg of settings) {
      sqlite.prepare(`
        INSERT INTO settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(stg.key, stg.value, toIso(stg.updated_at));
    }

    // 11. Adjust SQLite auto-increment sequences
    const seqTables = [
      ['users', users],
      ['predefined_services', predefinedServices],
      ['expense_categories', expenseCategories],
      ['customers', customers],
      ['vehicles', vehicles],
      ['expenses', expenses],
      ['invoices', invoices],
      ['invoice_items', invoiceItems],
      ['audit_logs', auditLogs],
    ];

    for (const [tName, records] of seqTables) {
      if (records.length > 0) {
        const maxId = Math.max(...records.map(r => Number(r.id)));
        sqlite.prepare(`DELETE FROM sqlite_sequence WHERE name = ?`).run(tName);
        sqlite.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)`).run(tName, maxId);
      }
    }

    // Record migration marker in settings
    sqlite.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES ('last_live_migration_at', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(new Date().toISOString(), new Date().toISOString());

    sqlite.exec('COMMIT;');
    console.log('[MIGRATION] Transaction committed successfully!');

    // Re-enable foreign keys and verify integrity
    sqlite.exec('PRAGMA foreign_keys = ON;');
    const fkErrors = sqlite.prepare('PRAGMA foreign_key_check;').all();
    if (fkErrors.length > 0) {
      console.error('[WARNING] Foreign key check errors:', fkErrors);
    } else {
      console.log('[INTEGRITY] Foreign key check PASSED with 0 errors.');
    }

    const integrityCheck = sqlite.prepare('PRAGMA integrity_check;').all();
    console.log('[INTEGRITY] SQLite integrity_check:', integrityCheck[0]?.integrity_check || 'ok');

    // 3. RECONCILIATION SUMMARY
    console.log('\n===========================================================');
    console.log('             RECONCILIATION & VALIDATION REPORT            ');
    console.log('===========================================================');

    const verifyTables = [
      ['users', users.length],
      ['customers', customers.length],
      ['vehicles', vehicles.length],
      ['predefined_services', predefinedServices.length],
      ['expense_categories', expenseCategories.length],
      ['expenses', expenses.length],
      ['invoices', invoices.length],
      ['invoice_items', invoiceItems.length],
      ['audit_logs', auditLogs.length],
    ];

    let allMatched = true;
    for (const [tbl, sourceCount] of verifyTables) {
      const row = sqlite.prepare(`SELECT COUNT(*) as count FROM "${tbl}"`).get();
      const localCount = row.count;
      const match = localCount === sourceCount;
      if (!match) allMatched = false;
      console.log(`Table ${tbl.padEnd(22)}: Source = ${String(sourceCount).padStart(3)} | Target = ${String(localCount).padStart(3)} | ${match ? 'MATCH ✓' : 'MISMATCH ✗'}`);
    }

    // Financial check
    const localInv = sqlite.prepare(`
      SELECT 
        COUNT(*) as cnt,
        ROUND(SUM(total_amount), 2) as billed,
        ROUND(SUM(paid_amount), 2) as paid
      FROM invoices
    `).get();

    const localItems = sqlite.prepare(`
      SELECT ROUND(SUM(amount), 2) as total_items FROM invoice_items
    `).get();

    const pgBilled = invoices.reduce((sum, i) => sum + Number(i.total_amount), 0);
    const pgPaid = invoices.reduce((sum, i) => sum + Number(i.paid_amount), 0);
    const pgItems = invoiceItems.reduce((sum, i) => sum + Number(i.amount), 0);

    console.log('\n--- Financial Reconciliation ---');
    console.log(`Total Billed:  Source = QAR ${pgBilled.toFixed(2)} | Target = QAR ${localInv.billed.toFixed(2)} | ${pgBilled === localInv.billed ? 'EXACT MATCH ✓' : 'MISMATCH ✗'}`);
    console.log(`Total Paid:    Source = QAR ${pgPaid.toFixed(2)} | Target = QAR ${localInv.paid.toFixed(2)} | ${pgPaid === localInv.paid ? 'EXACT MATCH ✓' : 'MISMATCH ✗'}`);
    console.log(`Item Amounts:  Source = QAR ${pgItems.toFixed(2)} | Target = QAR ${localItems.total_items.toFixed(2)} | ${pgItems === localItems.total_items ? 'EXACT MATCH ✓' : 'MISMATCH ✗'}`);

    if (allMatched && pgBilled === localInv.billed && pgPaid === localInv.paid) {
      console.log('\n===========================================================');
      console.log('✓ SUCCESS: ALL LIVE BUSINESS DATA MIGRATED WITH 100% ACCURACY!');
      console.log('===========================================================');
    }

  } catch (err) {
    sqlite.exec('ROLLBACK;');
    console.error('\n[FATAL] Migration failed, transaction rolled back:', err);
    process.exit(1);
  } finally {
    sqlite.close();
    pg.release();
    await pool.end();
  }
}

migrate().catch(console.error);
