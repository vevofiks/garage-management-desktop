/**
 * src/hooks/use-sync.ts
 *
 * Client-side hook for cloud synchronization state and automatic online sync.
 * While the desktop app has internet, local SQLite changes are pushed to Neon
 * and newer Neon rows are pulled back on a background schedule.
 */

import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { toast } from 'sonner';

export interface SyncStatus {
  isSyncing: boolean;
  lastSyncedAt: string | null;
  status: 'synced' | 'syncing' | 'offline' | 'error' | 'never';
  error: string | null;
  cloudConfigured: boolean;
  cloudUrlHost: string;
}

type SyncOptions = {
  silent?: boolean;
};

const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
const STARTUP_SYNC_DELAY_MS = 2500;

// Module-level guards so multiple useSync() consumers don't stack timers/requests.
let autoSyncStarted = false;
let syncRequestInFlight = false;
let lastAutoSyncAt = 0;

async function postSync(opts?: SyncOptions) {
  if (syncRequestInFlight) {
    return {
      success: true,
      skipped: true,
      silent: opts?.silent ?? false,
      pushedCount: 0,
      pulledCount: 0,
    };
  }

  syncRequestInFlight = true;
  try {
    const res = await fetch('/api/sync', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.success) {
      const err = new Error(data.error || 'Failed to synchronize with cloud database') as Error & {
        silent?: boolean;
        offline?: boolean;
      };
      err.silent = opts?.silent;
      err.offline = Boolean(data.offline);
      throw err;
    }
    return { ...data, silent: opts?.silent ?? false, skipped: false };
  } finally {
    syncRequestInFlight = false;
  }
}

export function useSync() {
  const queryClient = useQueryClient();
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  const { data: syncStatus, refetch } = useQuery<SyncStatus>({
    queryKey: queryKeys.sync.status,
    queryFn: async () => {
      const res = await fetch('/api/sync');
      if (!res.ok) throw new Error('Failed to fetch sync status');
      return res.json();
    },
    refetchInterval: 45000,
    refetchIntervalInBackground: false,
  });

  const invalidateAfterCloudChange = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.sync.status });
    queryClient.invalidateQueries({ queryKey: queryKeys.customers.all });
    queryClient.invalidateQueries({ queryKey: queryKeys.invoices.all });
    queryClient.invalidateQueries({ queryKey: queryKeys.expenses.all });
    queryClient.invalidateQueries({ queryKey: queryKeys.users.all });
    queryClient.invalidateQueries({ queryKey: queryKeys.predefinedServices.all });
    queryClient.invalidateQueries({ queryKey: queryKeys.reports.dashboard });
    queryClient.invalidateQueries({ queryKey: queryKeys.auditLogs.all });
    queryClient.invalidateQueries({ queryKey: ['settings', 'backup'] });
  };

  const syncMutation = useMutation({
    mutationFn: postSync,
    onSuccess: (data) => {
      if (data.skipped) return;
      lastAutoSyncAt = Date.now();
      invalidateAfterCloudChange();

      if (data.silent) return;

      const totalChanges = (data.pushedCount || 0) + (data.pulledCount || 0);
      if (totalChanges > 0) {
        toast.success(
          `Cloud sync completed (${data.pushedCount} uploaded, ${data.pulledCount} downloaded)`
        );
      } else {
        toast.success('Cloud sync complete — Neon is up to date.');
      }
    },
    onError: (err: Error & { silent?: boolean; offline?: boolean }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.sync.status });
      if (err.silent) return;
      toast.error(err.message || 'Sync failed. Local data remains safe.');
    },
  });

  const migrateMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/sync/migrate', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to migrate data from Neon cloud database');
      }
      return data;
    },
    onSuccess: (data) => {
      invalidateAfterCloudChange();
      const pulled = data.pulled || {};
      const total =
        (pulled.customers || 0) +
        (pulled.vehicles || 0) +
        (pulled.invoices || 0) +
        (pulled.invoice_items || 0) +
        (pulled.expenses || 0) +
        (pulled.users || 0);
      toast.success(
        total > 0
          ? `Migrated ${total} records from Neon into this desktop app.`
          : 'Migration complete — local database now matches Neon.'
      );
    },
    onError: (err: Error) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.sync.status });
      toast.error(err.message || 'Migration failed. Local data was not fully replaced.');
    },
  });

  // Keep online state in sync with the browser.
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      if (syncStatus?.cloudConfigured) {
        syncMutation.mutate({ silent: true });
      }
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [syncStatus?.cloudConfigured]);

  // One shared auto-sync scheduler for the whole app.
  useEffect(() => {
    if (!syncStatus?.cloudConfigured || autoSyncStarted) return;
    autoSyncStarted = true;

    const runSilentSync = () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (Date.now() - lastAutoSyncAt < 15_000) return;
      syncMutation.mutate({ silent: true });
    };

    const startupTimer = window.setTimeout(runSilentSync, STARTUP_SYNC_DELAY_MS);
    const intervalId = window.setInterval(runSilentSync, AUTO_SYNC_INTERVAL_MS);

    return () => {
      window.clearTimeout(startupTimer);
      window.clearInterval(intervalId);
      autoSyncStarted = false;
    };
  }, [syncStatus?.cloudConfigured]);

  const effectiveStatus = !isOnline
    ? 'offline'
    : syncMutation.isPending || migrateMutation.isPending
      ? 'syncing'
      : (syncStatus?.status ?? 'never');

  return {
    syncStatus,
    isOnline,
    status: effectiveStatus,
    isSyncing: syncMutation.isPending || Boolean(syncStatus?.isSyncing),
    isMigrating: migrateMutation.isPending,
    lastSyncedAt: syncStatus?.lastSyncedAt,
    cloudConfigured: syncStatus?.cloudConfigured ?? false,
    cloudUrlHost: syncStatus?.cloudUrlHost ?? 'Neon Cloud',
    syncNow: () => syncMutation.mutate({ silent: false }),
    migrateFromNeon: () => migrateMutation.mutate(),
    refetchStatus: refetch,
  };
}
