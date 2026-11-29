/**
 * Sequential invoice number helpers.
 * INV-{id} uses invoices.id. New invoices always continue from MAX(id)+1 so
 * numbers stay in order (no filling old middle gaps like INV-3 after INV-108).
 * Deleting the latest invoice reuses that number on the next create.
 */

import db from './db';

export function getNextInvoiceId(): number {
  const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM invoices').get() as {
    max_id: number;
  };
  return (Number(maxRow.max_id) || 0) + 1;
}

export function resetInvoiceIdSequence(): void {
  const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM invoices').get() as {
    max_id: number;
  };
  const maxId = Number(maxRow.max_id) || 0;
  try {
    const existing = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'invoices'").get() as
      | { seq: number }
      | undefined;
    if (existing) {
      db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'invoices'").run(maxId);
    } else if (maxId > 0) {
      db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('invoices', maxId);
    } else {
      db.prepare("DELETE FROM sqlite_sequence WHERE name = 'invoices'").run();
    }
  } catch (_) {
    try {
      db.exec('CREATE TABLE IF NOT EXISTS sqlite_sequence(name TEXT PRIMARY KEY, seq INTEGER)');
      db.prepare(
        "INSERT INTO sqlite_sequence (name, seq) VALUES ('invoices', ?) ON CONFLICT(name) DO UPDATE SET seq = excluded.seq"
      ).run(maxId);
    } catch (__) {}
  }
}

export function recordDeletedInvoice(invoiceId: number): void {
  db.prepare(
    `INSERT INTO deleted_records (entity, record_id, deleted_at)
     VALUES ('invoices', ?, CURRENT_TIMESTAMP)
     ON CONFLICT(entity, record_id) DO UPDATE SET deleted_at = excluded.deleted_at`
  ).run(invoiceId);
}

export function listDeletedInvoiceIds(): number[] {
  return (
    db
      .prepare("SELECT record_id FROM deleted_records WHERE entity = 'invoices' ORDER BY record_id")
      .all() as { record_id: number }[]
  ).map((r) => Number(r.record_id));
}

export function clearDeletedInvoice(invoiceId: number): void {
  db.prepare("DELETE FROM deleted_records WHERE entity = 'invoices' AND record_id = ?").run(invoiceId);
}

export function clearDeletedInvoices(invoiceIds: number[]): void {
  if (invoiceIds.length === 0) return;
  const stmt = db.prepare("DELETE FROM deleted_records WHERE entity = 'invoices' AND record_id = ?");
  const run = db.transaction((ids: number[]) => {
    for (const id of ids) stmt.run(id);
  });
  run(invoiceIds);
}
