/**
 * Shared 30-day free warranty reopen policy for B2B work orders.
 * Anchored strictly to the root original work order's completion timestamp
 * so warranty windows cannot be extended indefinitely via repeated reopens.
 */
export const B2B_WARRANTY_DAYS = 30;
export const B2B_WARRANTY_MS = B2B_WARRANTY_DAYS * 24 * 60 * 60 * 1000;

export const COMPLETED_WARRANTY_STATUSES = ['VERIFIED', 'CLOSED'] as const;
export const TERMINAL_WORK_ORDER_STATUSES = ['VERIFIED', 'CLOSED', 'CANCELLED'] as const;
export const NEW_FAULT_RESOLUTION = 'NEW_FAULT_NOT_COVERED';

export interface WarrantyInput {
  id: string;
  status: string;
  resolution?: string | null;
  isWarrantyReopen: boolean;
  reopenedFromId: string | null;
  warrantyRootId: string | null;
  warrantyExpiresAt: Date | null;
  reopenCount: number;
  reopenReason: string | null;
  completedAt: Date | null;
  verifiedAt: Date | null;
  previousTechnicianId?: string | null;
  previousTechnicianName?: string | null;
}

export interface ActiveReopenRef {
  id: string;
  requestNumber: string;
  status: string;
}

export interface WarrantyMeta {
  isWarrantyReopen: boolean;
  reopenedFromId: string | null;
  warrantyRootId: string | null;
  reopenCount: number;
  reopenReason: string | null;
  previousTechnicianId: string | null;
  previousTechnicianName: string | null;
  warrantyExpiresAt: string | null;
  warrantyDaysLeft: number | null;
  warrantyExpired: boolean;
  canReopen: boolean;
  activeReopenId: string | null;
  activeReopenRequestNumber: string | null;
}

export function resolveWarrantyRootId(w: {
  id: string;
  warrantyRootId?: string | null;
}): string {
  return w.warrantyRootId || w.id;
}

export function computeWarrantyExpiresAt(w: {
  warrantyExpiresAt?: Date | null;
  completedAt?: Date | null;
  verifiedAt?: Date | null;
}): Date | null {
  if (w.warrantyExpiresAt) return w.warrantyExpiresAt;
  const anchor = w.completedAt ?? w.verifiedAt;
  if (!anchor) return null;
  return new Date(anchor.getTime() + B2B_WARRANTY_MS);
}

export function computeWarrantyMeta(
  w: WarrantyInput,
  activeReopen?: ActiveReopenRef | null,
  now = new Date(),
): WarrantyMeta {
  const isDone = (COMPLETED_WARRANTY_STATUSES as readonly string[]).includes(w.status);
  const expiresAt = isDone || w.warrantyExpiresAt ? computeWarrantyExpiresAt(w) : null;
  const msLeft = expiresAt ? expiresAt.getTime() - now.getTime() : -1;
  const warrantyDaysLeft =
    expiresAt && msLeft > 0 ? Math.max(1, Math.ceil(msLeft / (24 * 60 * 60 * 1000))) : 0;
  const warrantyExpired = Boolean(expiresAt && msLeft <= 0);
  const hasActiveReopen = Boolean(activeReopen);
  const closedAsNewFault = w.resolution === NEW_FAULT_RESOLUTION;
  // A visit closed as a new unrelated fault cannot itself be reopened under free warranty.
  const canReopen = Boolean(
    isDone && !closedAsNewFault && expiresAt && msLeft > 0 && !hasActiveReopen,
  );

  return {
    isWarrantyReopen: w.isWarrantyReopen,
    reopenedFromId: w.reopenedFromId,
    warrantyRootId: w.warrantyRootId,
    reopenCount: w.reopenCount,
    reopenReason: w.reopenReason,
    previousTechnicianId: w.previousTechnicianId ?? null,
    previousTechnicianName: w.previousTechnicianName ?? null,
    warrantyExpiresAt: expiresAt ? expiresAt.toISOString() : null,
    warrantyDaysLeft: expiresAt ? warrantyDaysLeft : null,
    warrantyExpired,
    canReopen,
    activeReopenId: activeReopen?.id ?? null,
    activeReopenRequestNumber: activeReopen?.requestNumber ?? null,
  };
}
