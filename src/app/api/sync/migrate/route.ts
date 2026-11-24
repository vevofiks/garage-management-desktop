/**
 * Admin-only one-way migration: Neon PostgreSQL -> local SQLite.
 */

import { ok, withErrorHandling } from '@/lib/http';
import { requireRole } from '@/lib/auth';
import { migrateFromCloud } from '@/lib/migrate-from-cloud';

export const POST = withErrorHandling(async () => {
  await requireRole('admin');
  const result = await migrateFromCloud();
  return ok(result);
});
