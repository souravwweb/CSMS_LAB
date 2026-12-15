import { toast } from 'sonner';
import { ApiError, api } from '@/lib/api';

export interface GracefulStopOptions {
  sessionId?: number;
  externalTxId?: string;
  connectorId?: number;
  force?: boolean;
  label?: string;
}

export interface GracefulStopCallbacks {
  onReconciled?: () => void | Promise<void>;
  onCanForceStop?: () => void;
  onRefresh?: () => void | Promise<void>;
}

export async function executeGracefulRemoteStop(
  chargePointId: string,
  options: GracefulStopOptions,
  callbacks: GracefulStopCallbacks = {},
): Promise<void> {
  const displayLabel = options.label || chargePointId;
  try {
    const res = await api.remoteStop(chargePointId, {
      sessionId: options.sessionId,
      externalTxId: options.externalTxId,
      connectorId: options.connectorId,
      force: options.force,
    });

    if (res.status === 'ForceStopped') {
      toast.success(res.message || `Session force-stopped for ${displayLabel}`);
      await callbacks.onReconciled?.();
      return;
    }

    if (res.status === 'AlreadyStopped' || res.reconciled) {
      toast.info(res.message || `No active session on ${displayLabel}; state synced`);
      await callbacks.onReconciled?.();
      return;
    }

    if (res.status === 'Rejected') {
      toast.warning(
        res.message || `${displayLabel} rejected remote stop — click Force Stop to clear`,
      );
      callbacks.onCanForceStop?.();
      return;
    }

    toast.success(`Remote stop sent to ${displayLabel}`);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 404) {
        toast.info(`${displayLabel} is no longer available — refreshing state`);
        await callbacks.onRefresh?.();
        return;
      }
      if (err.canForceStop) {
        toast.warning(`${err.message} — click Force Stop to end the session`);
        callbacks.onCanForceStop?.();
        await callbacks.onRefresh?.();
        return;
      }
    }
    toast.error(err instanceof Error ? err.message : 'Remote stop failed');
  }
}
