import { randomBytes } from 'crypto';
import type { CouponScope, CouponType } from '../../generated/prisma/client';

export const GST_RATE_PERCENT = 18;
export const COUPON_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const SAFE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Convert rupee float to exact integer paise. */
export function toPaise(rupees: number): number {
  if (!Number.isFinite(rupees)) return 0;
  return Math.round(rupees * 100);
}

/** Convert integer paise to 2-decimal rupee float. */
export function fromPaise(paise: number): number {
  return Math.round(paise) / 100;
}

/** Round rupee float cleanly to 2 decimal places (paise precision). */
export function roundCurrency(rupees: number): number {
  return fromPaise(toPaise(rupees));
}

/** Canonical uppercase trimmed coupon code. Returns empty string if invalid. */
export function normalizeCouponCode(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/\s+/g, '');
}

/** Validate normalized coupon code syntax. */
export function isValidCouponCode(code: string): boolean {
  return COUPON_CODE_REGEX.test(code);
}

/**
 * Canonical phone fingerprint for single-use anti-fraud enforcement.
 * Ensures "+91 98765 43210", "09876543210", and "9876543210" collapse
 * to the exact same key inside the partial unique index.
 */
export function normalizePhoneSnapshot(raw: string | null | undefined): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits.slice(-15);
}

/** Cryptographically secure random coupon code generator without ambiguous chars. */
export function generateSecureCouponCode(
  prefix = 'MUBRYX',
  randomLength = 6,
): string {
  const cleanPrefix = (prefix || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 14);
  const len = Math.max(4, Math.min(12, Math.floor(randomLength)));
  const bytes = randomBytes(len);
  let suffix = '';
  for (let i = 0; i < len; i++) {
    suffix += SAFE_ALPHABET[bytes[i] % SAFE_ALPHABET.length];
  }
  if (!cleanPrefix) return suffix;
  return `${cleanPrefix}-${suffix}`.slice(0, 32);
}

export interface EvaluableCartLine {
  id: string;
  serviceId: string;
  categoryId: string;
  subCategoryId: string | null;
  quantity: number;
  unitPrice: number;
  /** True when the service already has a live catalog discountPrice < price. */
  isAlreadyDiscounted: boolean;
}

export interface CouponRuleSnapshot {
  type: CouponType;
  value: number;
  maxDiscountAmount: number | null;
  minOrderAmount: number;
  maxOrderAmount: number | null;
  excludeAlreadyDiscounted: boolean;
  scope: CouponScope;
  applicableCategoryIds: string[];
  applicableSubCategoryIds: string[];
  applicableServiceIds: string[];
}

export interface ComputedOfferBreakdown {
  fullSubtotal: number;
  eligibleSubtotal: number;
  ineligibleSubtotal: number;
  discountAmount: number;
  taxableAmount: number;
  taxBeforeCoupon: number;
  taxAfterCoupon: number;
  finalTotalAmount: number;
  eligibleItemIds: string[];
  perItemDiscountPaise: Record<string, number>;
}

/** Check whether one line item is covered by the coupon's scope & discount exclusion rules. */
export function isLineEligibleForCoupon(
  line: EvaluableCartLine,
  coupon: CouponRuleSnapshot,
): boolean {
  if (coupon.excludeAlreadyDiscounted && line.isAlreadyDiscounted) {
    return false;
  }
  switch (coupon.scope) {
    case 'ALL_SERVICES':
      return true;
    case 'SPECIFIC_CATEGORIES':
      return coupon.applicableCategoryIds.includes(line.categoryId);
    case 'SPECIFIC_SUBCATEGORIES':
      return Boolean(
        line.subCategoryId &&
          coupon.applicableSubCategoryIds.includes(line.subCategoryId),
      );
    case 'SPECIFIC_SERVICES':
      return coupon.applicableServiceIds.includes(line.serviceId);
    default:
      return false;
  }
}

/**
 * Compute authoritative coupon savings, 18% GST (on post-discount taxable value),
 * and grand total strictly in integer paise so zero floating-point drift occurs.
 * Allocates the discount proportionally across eligible lines (last item gets
 * rounding remainder so sum(perItemDiscountPaise) === discountPaise exactly).
 */
export function computeOfferBreakdown(
  lines: ReadonlyArray<EvaluableCartLine>,
  coupon: CouponRuleSnapshot,
): ComputedOfferBreakdown {
  let fullSubtotalPaise = 0;
  let eligibleSubtotalPaise = 0;
  const eligibleLines: Array<{ line: EvaluableCartLine; linePaise: number }> = [];

  for (const line of lines) {
    const qty = Math.max(0, Math.floor(line.quantity));
    const linePaise = Math.max(0, toPaise(line.unitPrice) * qty);
    fullSubtotalPaise += linePaise;
    if (linePaise > 0 && isLineEligibleForCoupon(line, coupon)) {
      eligibleSubtotalPaise += linePaise;
      eligibleLines.push({ line, linePaise });
    }
  }

  let discountPaise = 0;
  if (eligibleSubtotalPaise > 0 && coupon.value > 0) {
    if (coupon.type === 'PERCENTAGE') {
      const clampedPct = Math.min(100, Math.max(0, coupon.value));
      discountPaise = Math.round((eligibleSubtotalPaise * clampedPct) / 100);
      if (
        coupon.maxDiscountAmount !== null &&
        coupon.maxDiscountAmount !== undefined &&
        Number.isFinite(coupon.maxDiscountAmount) &&
        coupon.maxDiscountAmount >= 0
      ) {
        discountPaise = Math.min(discountPaise, toPaise(coupon.maxDiscountAmount));
      }
    } else {
      // FLAT discount in rupees, capped at eligible subtotal so total never goes negative
      discountPaise = Math.min(toPaise(coupon.value), eligibleSubtotalPaise);
    }
    discountPaise = Math.max(0, Math.min(discountPaise, eligibleSubtotalPaise));
  }

  // Exact pro-rata item discount allocation
  const perItemDiscountPaise: Record<string, number> = {};
  let allocatedPaise = 0;
  for (let i = 0; i < eligibleLines.length; i++) {
    const { line, linePaise } = eligibleLines[i];
    if (discountPaise === 0 || eligibleSubtotalPaise === 0) {
      perItemDiscountPaise[line.id] = 0;
      continue;
    }
    if (i === eligibleLines.length - 1) {
      perItemDiscountPaise[line.id] = Math.max(0, discountPaise - allocatedPaise);
    } else {
      const share = Math.round((discountPaise * linePaise) / eligibleSubtotalPaise);
      const bounded = Math.min(share, discountPaise - allocatedPaise);
      perItemDiscountPaise[line.id] = bounded;
      allocatedPaise += bounded;
    }
  }

  const ineligibleSubtotalPaise = Math.max(0, fullSubtotalPaise - eligibleSubtotalPaise);
  const taxablePaise = Math.max(0, fullSubtotalPaise - discountPaise);
  const taxBeforePaise = Math.round((fullSubtotalPaise * GST_RATE_PERCENT) / 100);
  const taxAfterPaise = Math.round((taxablePaise * GST_RATE_PERCENT) / 100);
  const finalTotalPaise = taxablePaise + taxAfterPaise;

  return {
    fullSubtotal: fromPaise(fullSubtotalPaise),
    eligibleSubtotal: fromPaise(eligibleSubtotalPaise),
    ineligibleSubtotal: fromPaise(ineligibleSubtotalPaise),
    discountAmount: fromPaise(discountPaise),
    taxableAmount: fromPaise(taxablePaise),
    taxBeforeCoupon: fromPaise(taxBeforePaise),
    taxAfterCoupon: fromPaise(taxAfterPaise),
    finalTotalAmount: fromPaise(finalTotalPaise),
    eligibleItemIds: eligibleLines.map((e) => e.line.id),
    perItemDiscountPaise,
  };
}

/** Human-readable short offer label (e.g. "10% OFF" or "₹150 OFF"). */
export function formatOfferLabel(
  type: CouponType,
  value: number,
  maxDiscountAmount?: number | null,
): string {
  if (type === 'PERCENTAGE') {
    const base = `${Number.isInteger(value) ? value : value.toFixed(1)}% OFF`;
    if (maxDiscountAmount && maxDiscountAmount > 0) {
      return `${base} up to ₹${maxDiscountAmount}`;
    }
    return base;
  }
  return `₹${Number.isInteger(value) ? value : value.toFixed(0)} OFF`;
}
