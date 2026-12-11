/**
 * Shared rules for recording parts used on a job (retail and B2B).
 *
 * Quantities are fixed-decimal: whole numbers for counted units, up to three
 * decimals for measured ones (1.5 m of pipe, 0.35 kg of refrigerant). Money is
 * computed in integer paise × thousandths so 0.35 × ₹2,400 is exactly ₹840.
 */
import { HttpException, HttpStatus } from '@nestjs/common';

/** Units that may carry decimals. Everything else is counted. */
export const MEASURED_UNITS = new Set(['m', 'ft', 'kg', 'g', 'l', 'ml']);
/** Units the apps may send. Catalogue entries use each, m or kg. */
export const USAGE_UNITS = new Set(['each', 'pcs', 'set', 'roll', 'm', 'ft', 'kg', 'g', 'l', 'ml']);
export const MAX_QUANTITY = 1000;

/** `errorCode` is what the global filter sends to clients as `error`. */
export function usageError(status: HttpStatus, message: string, errorCode: string, field?: string) {
  return new HttpException({ message, errorCode, ...(field ? { field } : {}) }, status);
}

/** Validates a quantity for `unit` and returns it normalised to ≤3 decimals. */
export function checkQuantity(raw: unknown, unit: string): number {
  const q = typeof raw === 'string' ? Number(raw) : (raw as number);
  if (typeof q !== 'number' || !Number.isFinite(q) || q <= 0 || q > MAX_QUANTITY) {
    throw usageError(HttpStatus.BAD_REQUEST, `Enter a quantity above 0 and up to ${MAX_QUANTITY}.`, 'INVALID_QUANTITY', 'quantity');
  }
  const milli = Math.round(q * 1000);
  if (Math.abs(milli - q * 1000) > 1e-6) {
    throw usageError(HttpStatus.BAD_REQUEST, 'Use at most 3 decimals (e.g. 0.35).', 'INVALID_QUANTITY', 'quantity');
  }
  if (!MEASURED_UNITS.has(unit) && milli % 1000 !== 0) {
    throw usageError(
      HttpStatus.BAD_REQUEST,
      `“${unit}” is counted in whole numbers. Use a measured unit (m, kg …) for part quantities.`,
      'INVALID_QUANTITY',
      'quantity',
    );
  }
  return milli / 1000;
}

export function checkUnit(raw: unknown, fallback = 'each'): string {
  const u = typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : fallback;
  if (!USAGE_UNITS.has(u)) {
    throw usageError(HttpStatus.BAD_REQUEST, `Unit “${u}” is not supported.`, 'INVALID_UNIT', 'unit');
  }
  return u;
}

/** unitPrice (₹ per unit) × quantity, exact to the paisa. */
export function lineTotalOf(unitPrice: number, quantity: number): number {
  const paise = Math.round(unitPrice * 100);
  const milli = Math.round(quantity * 1000);
  return Math.round((paise * milli) / 1000) / 100;
}

/** Retail lines that may be billed: confirmed and not removed. */
export const BILLABLE_BOOKING_PART = { status: 'CONFIRMED' as const, removedAt: null };

/** Amount a stored retail line contributes (older rows have no lineTotal). */
export function billedAmount(p: {
  unitPrice: number;
  quantity: number;
  lineTotal?: number | null;
  status?: string | null;
  removedAt?: Date | string | null;
}): number {
  if (p.removedAt || (p.status && p.status !== 'CONFIRMED')) return 0;
  return p.lineTotal ?? lineTotalOf(p.unitPrice, p.quantity);
}

export function sumBilled(parts: Parameters<typeof billedAmount>[0][] | null | undefined): number {
  return Math.round((parts ?? []).reduce((s, p) => s + billedAmount(p), 0) * 100) / 100;
}

/** Idempotency keys from apps: short, opaque, printable. */
export function checkIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^[A-Za-z0-9._:-]{8,80}$/.test(raw)) {
    throw usageError(HttpStatus.BAD_REQUEST, 'Invalid idempotency key.', 'INVALID_IDEMPOTENCY_KEY', 'idempotencyKey');
  }
  return raw;
}
