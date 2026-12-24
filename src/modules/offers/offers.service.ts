import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import {
  BookingStatus,
  Coupon,
  CouponScope,
  CouponStatus,
  CouponType,
  CouponVisibility,
  Prisma,
} from '../../generated/prisma/client';
import {
  effectiveUnitPrice,
  isServiceDirectlyAvailable,
} from '../catalog/catalog-availability.util';
import {
  AdminOfferQueryDto,
  CreateOfferDto,
  UpdateOfferDto,
  ValidateOfferItemDto,
} from './dto/offers.dto';
import {
  ComputedOfferBreakdown,
  EvaluableCartLine,
  computeOfferBreakdown,
  formatOfferLabel,
  fromPaise,
  generateSecureCouponCode,
  isValidCouponCode,
  normalizeCouponCode,
  normalizePhoneSnapshot,
  toPaise,
} from './offers.utils';

export type TxClient = Prisma.TransactionClient;

export interface OfferEvaluationContext {
  userId: string;
  userPhone: string;
  lines: EvaluableCartLine[];
  city?: string | null;
  now?: Date;
}

export interface OfferEvaluationFailure {
  ok: false;
  code:
    | 'COUPON_INVALID_FORMAT'
    | 'COUPON_NOT_FOUND'
    | 'COUPON_PAUSED'
    | 'COUPON_NOT_STARTED'
    | 'COUPON_EXPIRED'
    | 'COUPON_ARCHIVED'
    | 'COUPON_USAGE_LIMIT_REACHED'
    | 'COUPON_ALREADY_USED'
    | 'COUPON_FIRST_BOOKING_ONLY'
    | 'COUPON_NOT_APPLICABLE'
    | 'COUPON_MIN_ORDER_NOT_MET'
    | 'COUPON_MAX_ORDER_EXCEEDED';
  message: string;
  httpStatus: number;
}

export interface OfferEvaluationSuccess {
  ok: true;
  coupon: Coupon;
  breakdown: ComputedOfferBreakdown;
}

export type OfferEvaluationResult =
  | OfferEvaluationSuccess
  | OfferEvaluationFailure;

const VALIDATE_RATE_LIMIT_MAX = 25;
const VALIDATE_RATE_LIMIT_WINDOW_SEC = 300;
const CANCELLED_OR_FAILED_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.CANCELLED,
  BookingStatus.FAILED,
];

const CANCELLABLE_RELEASE_STATUSES: readonly BookingStatus[] = [
  BookingStatus.PENDING_MATCHING,
  BookingStatus.TECHNICIAN_SEARCHING,
  BookingStatus.PARTIALLY_ASSIGNED,
  BookingStatus.TECHNICIAN_ASSIGNED,
  BookingStatus.TECHNICIAN_ACCEPTED,
];

function throwOfferError(failure: OfferEvaluationFailure): never {
  throw new HttpException(
    {
      message: failure.message,
      errorCode: failure.code,
    },
    failure.httpStatus,
  );
}

function cleanIds(arr?: string[] | null): string[] {
  if (!Array.isArray(arr)) return [];
  return Array.from(
    new Set(arr.map((s) => String(s || '').trim()).filter(Boolean)),
  );
}

function effectiveAdminStatus(c: Coupon, now = new Date()): CouponStatus {
  if (c.status === 'ACTIVE' && c.expiresAt && c.expiresAt.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return c.status;
}

@Injectable()
export class OffersService {
  private readonly logger = new Logger(OffersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // ── Rate-limit protection against coupon brute-force enumeration ───────────

  private async assertValidateRateLimit(userId: string): Promise<void> {
    try {
      const client = this.redis.getClient();
      const key = `ratelimit:offer:validate:${userId}`;
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, VALIDATE_RATE_LIMIT_WINDOW_SEC);
      }
      if (count > VALIDATE_RATE_LIMIT_MAX) {
        throw new HttpException(
          {
            message: 'Too many coupon attempts. Please wait a few minutes and try again.',
            errorCode: 'COUPON_RATE_LIMITED',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      // Fail-open on transient Redis blip so legitimate checkouts aren't blocked
      this.logger.warn(`Offer rate-limit check skipped: ${(err as Error)?.message}`);
    }
  }

  // ── Cart Line Loaders ──────────────────────────────────────────────────────

  async loadEvaluableLinesForUserCart(
    userId: string,
    db: TxClient | PrismaService = this.prisma,
  ): Promise<EvaluableCartLine[]> {
    const cart = await db.cart.findFirst({
      where: { customerId: userId, status: 'ACTIVE' },
      include: {
        items: {
          include: {
            service: {
              include: {
                Category: true,
                subCategory: true,
                parent: { include: { Category: true, subCategory: true } },
              },
            },
          },
        },
      },
    });
    if (!cart || cart.items.length === 0) return [];
    const lines: EvaluableCartLine[] = [];
    for (const item of cart.items) {
      if (!isServiceDirectlyAvailable(item.service)) continue;
      const unitPrice = effectiveUnitPrice(
        item.service.price,
        item.service.discountPrice,
      );
      const isAlreadyDiscounted =
        item.service.discountPrice !== null &&
        item.service.discountPrice !== undefined &&
        Number.isFinite(item.service.discountPrice) &&
        item.service.discountPrice < item.service.price;
      lines.push({
        id: item.id,
        serviceId: item.serviceId,
        categoryId: item.service.categoryId,
        subCategoryId: item.service.subCategoryId,
        quantity: item.quantity,
        unitPrice,
        isAlreadyDiscounted,
      });
    }
    return lines;
  }

  async loadEvaluableLinesFromItems(
    items: ValidateOfferItemDto[],
  ): Promise<EvaluableCartLine[]> {
    if (!items.length) return [];
    const ids = Array.from(new Set(items.map((i) => i.serviceId)));
    const services = await this.prisma.service.findMany({
      where: { id: { in: ids } },
      include: {
        Category: true,
        subCategory: true,
        parent: { include: { Category: true, subCategory: true } },
      },
    });
    const byId = new Map(services.map((s) => [s.id, s]));
    const lines: EvaluableCartLine[] = [];
    for (const reqItem of items) {
      const svc = byId.get(reqItem.serviceId);
      if (!svc || !isServiceDirectlyAvailable(svc)) continue;
      const unitPrice = effectiveUnitPrice(svc.price, svc.discountPrice);
      const isAlreadyDiscounted =
        svc.discountPrice !== null &&
        svc.discountPrice !== undefined &&
        Number.isFinite(svc.discountPrice) &&
        svc.discountPrice < svc.price;
      lines.push({
        id: svc.id,
        serviceId: svc.id,
        categoryId: svc.categoryId,
        subCategoryId: svc.subCategoryId,
        quantity: reqItem.quantity,
        unitPrice,
        isAlreadyDiscounted,
      });
    }
    return lines;
  }

  // ── Core Single-Source-of-Truth Rule Evaluator ─────────────────────────────

  async evaluateCouponRules(
    db: TxClient | PrismaService,
    coupon: Coupon | null,
    ctx: OfferEvaluationContext,
  ): Promise<OfferEvaluationResult> {
    const now = ctx.now ?? new Date();
    if (!coupon) {
      return {
        ok: false,
        code: 'COUPON_NOT_FOUND',
        message: 'Coupon code not found. Please check and try again.',
        httpStatus: HttpStatus.NOT_FOUND,
      };
    }
    if (coupon.status === 'ARCHIVED') {
      return {
        ok: false,
        code: 'COUPON_ARCHIVED',
        message: 'This coupon is no longer available.',
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (coupon.status === 'DRAFT' || coupon.status === 'PAUSED') {
      return {
        ok: false,
        code: 'COUPON_PAUSED',
        message: 'This offer is currently paused.',
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (coupon.status === 'EXPIRED') {
      return {
        ok: false,
        code: 'COUPON_EXPIRED',
        message: 'This coupon has expired.',
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (coupon.startsAt && now.getTime() < coupon.startsAt.getTime()) {
      return {
        ok: false,
        code: 'COUPON_NOT_STARTED',
        message: `This offer starts on ${coupon.startsAt.toLocaleDateString('en-IN')}.`,
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (coupon.expiresAt && now.getTime() > coupon.expiresAt.getTime()) {
      return {
        ok: false,
        code: 'COUPON_EXPIRED',
        message: 'This coupon has expired.',
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (
      coupon.totalUsageLimit !== null &&
      coupon.usedCount >= coupon.totalUsageLimit
    ) {
      return {
        ok: false,
        code: 'COUPON_USAGE_LIMIT_REACHED',
        message: 'This offer has reached its maximum usage limit.',
        httpStatus: HttpStatus.CONFLICT,
      };
    }

    // Per-user usage check (strictly checks BOTH userId AND normalized phone snapshot)
    const phoneKey = normalizePhoneSnapshot(ctx.userPhone);
    const identityOr: Prisma.CouponRedemptionWhereInput[] = [
      { userId: ctx.userId },
    ];
    if (phoneKey) identityOr.push({ userPhoneSnapshot: phoneKey });

    const userRedemptionCount = await db.couponRedemption.count({
      where: {
        couponId: coupon.id,
        status: 'REDEEMED',
        OR: identityOr,
      },
    });
    if (userRedemptionCount >= coupon.perUserLimit) {
      return {
        ok: false,
        code: 'COUPON_ALREADY_USED',
        message:
          coupon.perUserLimit === 1
            ? `You have already used coupon ${coupon.code}. Each user can use it only once.`
            : `You have reached the ${coupon.perUserLimit}-time limit for coupon ${coupon.code}.`,
        httpStatus: HttpStatus.CONFLICT,
      };
    }

    // First-booking-only protection
    if (coupon.firstBookingOnly) {
      const priorBookings = await db.booking.count({
        where: {
          customerId: ctx.userId,
          status: { notIn: CANCELLED_OR_FAILED_BOOKING_STATUSES },
        },
      });
      if (priorBookings > 0) {
        return {
          ok: false,
          code: 'COUPON_FIRST_BOOKING_ONLY',
          message: `Coupon ${coupon.code} is valid only on your first booking.`,
          httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
        };
      }
    }

    // Price & scope eligibility (offers are location-independent)
    const breakdown = computeOfferBreakdown(ctx.lines, coupon);
    if (ctx.lines.length > 0 && breakdown.eligibleItemIds.length === 0) {
      return {
        ok: false,
        code: 'COUPON_NOT_APPLICABLE',
        message: coupon.excludeAlreadyDiscounted
          ? `Coupon ${coupon.code} does not apply to already-discounted or selected services.`
          : `Coupon ${coupon.code} is not applicable to the services in your cart.`,
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (
      coupon.minOrderAmount > 0 &&
      breakdown.eligibleSubtotal < coupon.minOrderAmount
    ) {
      const shortBy = fromPaise(
        Math.max(0, toPaise(coupon.minOrderAmount) - toPaise(breakdown.eligibleSubtotal)),
      );
      return {
        ok: false,
        code: 'COUPON_MIN_ORDER_NOT_MET',
        message: `Add ₹${shortBy} more in eligible services to use ${coupon.code} (minimum ₹${coupon.minOrderAmount}).`,
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }
    if (
      coupon.maxOrderAmount !== null &&
      coupon.maxOrderAmount > 0 &&
      breakdown.eligibleSubtotal > coupon.maxOrderAmount
    ) {
      return {
        ok: false,
        code: 'COUPON_MAX_ORDER_EXCEEDED',
        message: `Coupon ${coupon.code} is valid on orders up to ₹${coupon.maxOrderAmount}.`,
        httpStatus: HttpStatus.UNPROCESSABLE_ENTITY,
      };
    }

    return { ok: true, coupon, breakdown };
  }

  // ── Customer API: Available Public Offers & Code Validation ────────────────

  async getAvailableOffers(
    userId: string,
    opts?: { items?: ValidateOfferItemDto[]; city?: string },
  ) {
    const [user, lines] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, phone: true },
      }),
      opts?.items?.length
        ? this.loadEvaluableLinesFromItems(opts.items)
        : this.loadEvaluableLinesForUserCart(userId),
    ]);
    if (!user) throw new NotFoundException('User not found.');

    const now = new Date();
    const coupons = await this.prisma.coupon.findMany({
      where: {
        visibility: 'PUBLIC',
        status: 'ACTIVE',
        startsAt: { lte: now },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'desc' }],
      take: 30,
    });

    const phoneKey = normalizePhoneSnapshot(user.phone);
    const couponIds = coupons.map((c) => c.id);
    const [redemptions, priorBookingsCount] = couponIds.length
      ? await Promise.all([
          this.prisma.couponRedemption.groupBy({
            by: ['couponId'],
            where: {
              couponId: { in: couponIds },
              status: 'REDEEMED',
              OR: [
                { userId },
                ...(phoneKey ? [{ userPhoneSnapshot: phoneKey }] : []),
              ],
            },
            _count: { _all: true },
          }),
          this.prisma.booking.count({
            where: {
              customerId: userId,
              status: { notIn: CANCELLED_OR_FAILED_BOOKING_STATUSES },
            },
          }),
        ])
      : [[], 0];

    const usedMap = new Map(
      redemptions.map((r) => [r.couponId, r._count._all]),
    );

    const results = coupons
      .filter(
        (c) =>
          c.totalUsageLimit === null || c.usedCount < c.totalUsageLimit,
      )
      .map((c) => {
        const userUsed = usedMap.get(c.id) ?? 0;
        const alreadyUsed = userUsed >= c.perUserLimit;
        const breakdown = computeOfferBreakdown(lines, c);
        let isEligible = !alreadyUsed;
        let ineligibleReason: string | null = alreadyUsed
          ? 'Already used'
          : null;

        if (isEligible && c.firstBookingOnly && priorBookingsCount > 0) {
          isEligible = false;
          ineligibleReason = 'Valid on first booking only';
        }
        if (
          isEligible &&
          lines.length > 0 &&
          breakdown.eligibleItemIds.length === 0
        ) {
          isEligible = false;
          ineligibleReason = 'Not applicable to selected services';
        }
        if (
          isEligible &&
          lines.length > 0 &&
          c.minOrderAmount > 0 &&
          breakdown.eligibleSubtotal < c.minOrderAmount
        ) {
          const shortBy = fromPaise(
            Math.max(
              0,
              toPaise(c.minOrderAmount) - toPaise(breakdown.eligibleSubtotal),
            ),
          );
          isEligible = false;
          ineligibleReason = `Add ₹${shortBy} more to unlock`;
        }
        if (
          isEligible &&
          c.maxOrderAmount &&
          breakdown.eligibleSubtotal > c.maxOrderAmount
        ) {
          isEligible = false;
          ineligibleReason = `Valid up to ₹${c.maxOrderAmount}`;
        }

        return {
          id: c.id,
          code: c.code,
          title: c.title,
          description: c.description,
          badgeLabel: c.badgeLabel,
          offerLabel: formatOfferLabel(c.type, c.value, c.maxDiscountAmount),
          type: c.type,
          value: c.value,
          maxDiscountAmount: c.maxDiscountAmount,
          minOrderAmount: c.minOrderAmount,
          maxOrderAmount: c.maxOrderAmount,
          perUserLimit: c.perUserLimit,
          firstBookingOnly: c.firstBookingOnly,
          scope: c.scope,
          expiresAt: c.expiresAt?.toISOString() ?? null,
          alreadyUsed,
          isEligible,
          ineligibleReason,
          estimatedDiscount: isEligible ? breakdown.discountAmount : 0,
        };
      });

    // Put eligible offers first, ordered by highest savings descending
    results.sort((a, b) => {
      if (a.isEligible !== b.isEligible) return a.isEligible ? -1 : 1;
      if (a.alreadyUsed !== b.alreadyUsed) return a.alreadyUsed ? 1 : -1;
      return b.estimatedDiscount - a.estimatedDiscount;
    });

    const bestOffer = results.find(
      (o) => o.isEligible && o.estimatedDiscount > 0,
    );
    return results.map((o) => ({
      ...o,
      isBestOffer: Boolean(bestOffer && o.id === bestOffer.id),
    }));
  }

  async validateCouponForUser(
    userId: string,
    rawCode: string,
    opts?: { items?: ValidateOfferItemDto[]; city?: string },
  ) {
    await this.assertValidateRateLimit(userId);
    const code = normalizeCouponCode(rawCode);
    if (!isValidCouponCode(code)) {
      throwOfferError({
        ok: false,
        code: 'COUPON_INVALID_FORMAT',
        message: 'Enter a valid coupon code (letters, numbers, hyphen).',
        httpStatus: HttpStatus.BAD_REQUEST,
      });
    }

    const [user, coupon, lines] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, phone: true },
      }),
      this.prisma.coupon.findUnique({ where: { code } }),
      opts?.items?.length
        ? this.loadEvaluableLinesFromItems(opts.items)
        : this.loadEvaluableLinesForUserCart(userId),
    ]);
    if (!user) throw new NotFoundException('User not found.');

    const evalRes = await this.evaluateCouponRules(this.prisma, coupon, {
      userId: user.id,
      userPhone: user.phone,
      lines,
      city: opts?.city ?? null,
    });
    if (!evalRes.ok) {
      throwOfferError(evalRes);
    }

    return {
      valid: true,
      coupon: {
        id: evalRes.coupon.id,
        code: evalRes.coupon.code,
        title: evalRes.coupon.title,
        description: evalRes.coupon.description,
        badgeLabel: evalRes.coupon.badgeLabel,
        offerLabel: formatOfferLabel(
          evalRes.coupon.type,
          evalRes.coupon.value,
          evalRes.coupon.maxDiscountAmount,
        ),
        type: evalRes.coupon.type,
        value: evalRes.coupon.value,
        maxDiscountAmount: evalRes.coupon.maxDiscountAmount,
        minOrderAmount: evalRes.coupon.minOrderAmount,
        perUserLimit: evalRes.coupon.perUserLimit,
        firstBookingOnly: evalRes.coupon.firstBookingOnly,
        expiresAt: evalRes.coupon.expiresAt?.toISOString() ?? null,
      },
      pricing: {
        subtotal: evalRes.breakdown.fullSubtotal,
        eligibleSubtotal: evalRes.breakdown.eligibleSubtotal,
        discount: evalRes.breakdown.discountAmount,
        taxableAmount: evalRes.breakdown.taxableAmount,
        tax: evalRes.breakdown.taxAfterCoupon,
        total: evalRes.breakdown.finalTotalAmount,
      },
    };
  }

  /**
   * Used by CartService to validate and persist a coupon onto the active DB cart.
   */
  async assertCouponApplicableToCart(
    userId: string,
    rawCode: string,
    lines: EvaluableCartLine[],
  ): Promise<OfferEvaluationSuccess> {
    await this.assertValidateRateLimit(userId);
    const code = normalizeCouponCode(rawCode);
    if (!isValidCouponCode(code)) {
      throwOfferError({
        ok: false,
        code: 'COUPON_INVALID_FORMAT',
        message: 'Enter a valid coupon code (letters, numbers, hyphen).',
        httpStatus: HttpStatus.BAD_REQUEST,
      });
    }
    const [user, coupon] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, phone: true },
      }),
      this.prisma.coupon.findUnique({ where: { code } }),
    ]);
    if (!user) throw new NotFoundException('User not found.');
    const res = await this.evaluateCouponRules(this.prisma, coupon, {
      userId: user.id,
      userPhone: user.phone,
      lines,
    });
    if (!res.ok) throwOfferError(res);
    return res;
  }

  // ── Booking Transaction: Atomic Lock, Validate, Reserve & Redeem ───────────

  /**
   * Called strictly inside `booking.service.ts`'s PostgreSQL `$transaction`.
   * Executes `SELECT id FROM coupons WHERE code = $1 FOR UPDATE` so concurrent
   * bookings by the same user OR hitting global usage cap serialize cleanly.
   * Storage-level partial unique indexes provide a second unbreakable barrier.
   */
  async lockAndPrepareRedemptionInTx(
    tx: TxClient,
    params: {
      rawCode: string;
      userId: string;
      userPhone: string;
      lines: EvaluableCartLine[];
      city?: string | null;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
  ): Promise<{
    coupon: Coupon;
    breakdown: ComputedOfferBreakdown;
    commitRedemption: (bookingId: string, bookingNumber: string) => Promise<void>;
  }> {
    const code = normalizeCouponCode(params.rawCode);
    if (!isValidCouponCode(code)) {
      throwOfferError({
        ok: false,
        code: 'COUPON_INVALID_FORMAT',
        message: 'Invalid coupon code format.',
        httpStatus: HttpStatus.BAD_REQUEST,
      });
    }

    // Lock coupon row for the duration of the booking transaction
    if (typeof tx.$queryRaw === 'function') {
      await tx.$queryRaw`SELECT id FROM "coupons" WHERE "code" = ${code} FOR UPDATE`;
    }

    const coupon = await tx.coupon.findUnique({ where: { code } });
    const evalRes = await this.evaluateCouponRules(tx, coupon, {
      userId: params.userId,
      userPhone: params.userPhone,
      lines: params.lines,
      city: params.city ?? null,
    });
    if (!evalRes.ok) throwOfferError(evalRes);

    const lockedCoupon = evalRes.coupon;
    const breakdown = evalRes.breakdown;
    const phoneSnapshot = normalizePhoneSnapshot(params.userPhone) || params.userId;

    const commitRedemption = async (
      bookingId: string,
      bookingNumber: string,
    ): Promise<void> => {
      // Atomic conditional increment guarding global totalUsageLimit
      if (lockedCoupon.totalUsageLimit !== null) {
        const inc = await tx.coupon.updateMany({
          where: {
            id: lockedCoupon.id,
            usedCount: { lt: lockedCoupon.totalUsageLimit },
          },
          data: { usedCount: { increment: 1 } },
        });
        if (inc.count !== 1) {
          throwOfferError({
            ok: false,
            code: 'COUPON_USAGE_LIMIT_REACHED',
            message: `Coupon ${lockedCoupon.code} has just reached its usage limit.`,
            httpStatus: HttpStatus.CONFLICT,
          });
        }
      } else {
        await tx.coupon.update({
          where: { id: lockedCoupon.id },
          data: { usedCount: { increment: 1 } },
        });
      }

      try {
        await tx.couponRedemption.create({
          data: {
            couponId: lockedCoupon.id,
            userId: params.userId,
            userPhoneSnapshot: phoneSnapshot,
            bookingId,
            bookingNumberSnapshot: bookingNumber,
            status: 'REDEEMED',
            enforcesSingleUse: lockedCoupon.perUserLimit === 1,
            eligibleSubtotal: breakdown.eligibleSubtotal,
            discountAmount: breakdown.discountAmount,
            taxBeforeCoupon: breakdown.taxBeforeCoupon,
            taxAfterCoupon: breakdown.taxAfterCoupon,
            finalTotalAmount: breakdown.finalTotalAmount,
            couponCodeSnapshot: lockedCoupon.code,
            couponTypeSnapshot: lockedCoupon.type,
            couponValueSnapshot: lockedCoupon.value,
            ipAddress: params.ipAddress?.slice(0, 64) ?? null,
            userAgent: params.userAgent?.slice(0, 300) ?? null,
          },
        });
      } catch (err: any) {
        if (
          err?.code === 'P2002' ||
          String(err?.message || '').includes('coupon_redemptions_single_use')
        ) {
          throw new ConflictException({
            message: `You have already used coupon ${lockedCoupon.code}. Each user can redeem it only once.`,
            errorCode: 'COUPON_ALREADY_USED',
          });
        }
        throw err;
      }
    };

    return { coupon: lockedCoupon, breakdown, commitRedemption };
  }

  /**
   * Release redemption ONLY when:
   *  1. Admin explicitly enabled `coupon.restoreOnCancel === true`
   *  2. Booking was cancelled before work started
   *  3. Redemption is currently `REDEEMED`
   */
  async releaseOnCancelInTx(
    tx: TxClient,
    bookingId: string,
    bookingStatusBeforeCancel: string,
    reason: string,
  ): Promise<boolean> {
    if (!CANCELLABLE_RELEASE_STATUSES.includes(bookingStatusBeforeCancel as BookingStatus)) {
      return false;
    }
    const redemption = await tx.couponRedemption.findUnique({
      where: { bookingId },
      include: { coupon: { select: { id: true, restoreOnCancel: true } } },
    });
    if (!redemption || redemption.status !== 'REDEEMED') return false;
    if (!redemption.coupon.restoreOnCancel) return false;

    const released = await tx.couponRedemption.updateMany({
      where: { id: redemption.id, status: 'REDEEMED' },
      data: {
        status: 'RELEASED',
        releasedAt: new Date(),
        releaseReason: reason.slice(0, 300),
      },
    });
    if (released.count === 1) {
      await tx.coupon.updateMany({
        where: { id: redemption.couponId, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
      return true;
    }
    return false;
  }

  // ── Admin Offer Settings CRUD ──────────────────────────────────────────────

  private assertCrossFieldRules(data: {
    type: CouponType;
    value: number;
    minOrderAmount?: number;
    maxOrderAmount?: number | null;
    scope?: CouponScope;
    applicableCategoryIds?: string[];
    applicableSubCategoryIds?: string[];
    applicableServiceIds?: string[];
    startsAt?: Date;
    expiresAt?: Date | null;
  }) {
    if (data.type === 'PERCENTAGE' && (data.value <= 0 || data.value > 100)) {
      throw new BadRequestException(
        'Percentage discount value must be between 0.01 and 100.',
      );
    }
    if (data.type === 'FLAT' && data.value <= 0) {
      throw new BadRequestException('Flat discount value must be greater than 0.');
    }
    if (
      data.maxOrderAmount !== null &&
      data.maxOrderAmount !== undefined &&
      data.minOrderAmount !== undefined &&
      data.maxOrderAmount < data.minOrderAmount
    ) {
      throw new BadRequestException(
        'Maximum order amount cannot be less than minimum order amount.',
      );
    }
    if (
      data.startsAt &&
      data.expiresAt &&
      data.expiresAt.getTime() <= data.startsAt.getTime()
    ) {
      throw new BadRequestException('Expiry date must be after the start date.');
    }
    if (
      data.scope === 'SPECIFIC_CATEGORIES' &&
      !(data.applicableCategoryIds?.length)
    ) {
      throw new BadRequestException(
        'Select at least one category for category-specific offers.',
      );
    }
    if (
      data.scope === 'SPECIFIC_SUBCATEGORIES' &&
      !(data.applicableSubCategoryIds?.length)
    ) {
      throw new BadRequestException(
        'Select at least one subcategory for subcategory-specific offers.',
      );
    }
    if (
      data.scope === 'SPECIFIC_SERVICES' &&
      !(data.applicableServiceIds?.length)
    ) {
      throw new BadRequestException(
        'Select at least one service for service-specific offers.',
      );
    }
  }

  private toAdminDto(c: Coupon, discountGiven = 0) {
    return {
      ...c,
      effectiveStatus: effectiveAdminStatus(c),
      offerLabel: formatOfferLabel(c.type, c.value, c.maxDiscountAmount),
      totalDiscountGiven: Math.round(discountGiven * 100) / 100,
      startsAt: c.startsAt.toISOString(),
      expiresAt: c.expiresAt?.toISOString() ?? null,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    };
  }

  async generateUniqueCode(prefix = 'MUBRYX', length = 6): Promise<{ code: string }> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateSecureCouponCode(prefix, length);
      const exists = await this.prisma.coupon.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      if (!exists) return { code: candidate };
    }
    return { code: generateSecureCouponCode(prefix, 8) };
  }

  async listAdmin(query: AdminOfferQueryDto) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const where: Prisma.CouponWhereInput = {};

    const now = new Date();
    if (query.status && query.status !== 'ALL') {
      const st = query.status.toUpperCase();
      if (st === 'EXPIRED') {
        where.OR = [
          { status: 'EXPIRED' },
          { status: 'ACTIVE', expiresAt: { lte: now } },
        ];
      } else if (st === 'ACTIVE') {
        where.status = 'ACTIVE';
        where.OR = [{ expiresAt: null }, { expiresAt: { gt: now } }];
      } else if (
        st === 'DRAFT' ||
        st === 'PAUSED' ||
        st === 'ARCHIVED'
      ) {
        where.status = st as CouponStatus;
      }
    }
    if (query.type && (query.type === 'PERCENTAGE' || query.type === 'FLAT')) {
      where.type = query.type as CouponType;
    }
    if (
      query.visibility &&
      (query.visibility === 'PUBLIC' || query.visibility === 'PRIVATE')
    ) {
      where.visibility = query.visibility as CouponVisibility;
    }
    const q = query.search?.trim();
    if (q) {
      where.AND = [
        {
          OR: [
            { code: { contains: q, mode: 'insensitive' } },
            { title: { contains: q, mode: 'insensitive' } },
            { badgeLabel: { contains: q, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const [items, total, totalAll, activeCount, redemptionAgg, perCouponAgg] =
      await Promise.all([
        this.prisma.coupon.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.coupon.count({ where }),
        this.prisma.coupon.count({ where: { status: { not: 'ARCHIVED' } } }),
        this.prisma.coupon.count({
          where: {
            status: 'ACTIVE',
            startsAt: { lte: now },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        }),
        this.prisma.couponRedemption.aggregate({
          where: { status: 'REDEEMED' },
          _count: { _all: true },
          _sum: { discountAmount: true },
        }),
        this.prisma.couponRedemption.groupBy({
          by: ['couponId'],
          where: { status: 'REDEEMED' },
          _sum: { discountAmount: true },
        }),
      ]);

    const discountByCoupon = new Map(
      perCouponAgg.map((r) => [r.couponId, r._sum.discountAmount ?? 0]),
    );

    return {
      items: items.map((c) => this.toAdminDto(c, discountByCoupon.get(c.id) ?? 0)),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      summary: {
        totalOffers: totalAll,
        activeOffers: activeCount,
        totalRedemptions: redemptionAgg._count._all ?? 0,
        totalDiscountGiven:
          Math.round((redemptionAgg._sum.discountAmount ?? 0) * 100) / 100,
      },
    };
  }

  async getAdminById(id: string) {
    const [coupon, agg] = await Promise.all([
      this.prisma.coupon.findUnique({ where: { id } }),
      this.prisma.couponRedemption.aggregate({
        where: { couponId: id, status: 'REDEEMED' },
        _sum: { discountAmount: true },
      }),
    ]);
    if (!coupon) throw new NotFoundException('Offer not found.');
    return this.toAdminDto(coupon, agg._sum.discountAmount ?? 0);
  }

  async createAdmin(dto: CreateOfferDto, adminId: string) {
    const code = normalizeCouponCode(dto.code);
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : new Date();
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    const scope = dto.scope ?? 'ALL_SERVICES';
    const applicableCategoryIds = cleanIds(dto.applicableCategoryIds);
    const applicableSubCategoryIds = cleanIds(dto.applicableSubCategoryIds);
    const applicableServiceIds = cleanIds(dto.applicableServiceIds);

    this.assertCrossFieldRules({
      type: dto.type,
      value: dto.value,
      minOrderAmount: dto.minOrderAmount ?? 0,
      maxOrderAmount: dto.maxOrderAmount ?? null,
      scope,
      applicableCategoryIds,
      applicableSubCategoryIds,
      applicableServiceIds,
      startsAt,
      expiresAt,
    });

    try {
      const created = await this.prisma.coupon.create({
        data: {
          code,
          title: dto.title.trim(),
          description: dto.description?.trim() || null,
          badgeLabel: dto.badgeLabel?.trim() || null,
          type: dto.type,
          value: dto.value,
          maxDiscountAmount:
            dto.type === 'PERCENTAGE' ? (dto.maxDiscountAmount ?? null) : null,
          minOrderAmount: dto.minOrderAmount ?? 0,
          maxOrderAmount: dto.maxOrderAmount ?? null,
          perUserLimit: dto.perUserLimit ?? 1,
          totalUsageLimit: dto.totalUsageLimit ?? null,
          firstBookingOnly: dto.firstBookingOnly ?? false,
          restoreOnCancel: dto.restoreOnCancel ?? false,
          excludeAlreadyDiscounted: dto.excludeAlreadyDiscounted ?? false,
          scope,
          applicableCategoryIds,
          applicableSubCategoryIds,
          applicableServiceIds,
          applicableCities: [],
          visibility: dto.visibility ?? 'PUBLIC',
          status: dto.status ?? 'ACTIVE',
          startsAt,
          expiresAt,
          displayOrder: dto.displayOrder ?? 0,
          createdByAdminId: adminId,
          updatedByAdminId: adminId,
        },
      });
      return this.toAdminDto(created, 0);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(`Coupon code "${code}" already exists.`);
      }
      throw err;
    }
  }

  async updateAdmin(id: string, dto: UpdateOfferDto, adminId: string) {
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Offer not found.');
    if (dto.expectedVersion && dto.expectedVersion !== existing.version) {
      throw new ConflictException({
        message: 'This offer was updated by another admin. Refresh and try again.',
        errorCode: 'VERSION_CONFLICT',
        currentVersion: existing.version,
      });
    }

    const nextType = dto.type ?? existing.type;
    const nextValue = dto.value ?? existing.value;
    const nextMin = dto.minOrderAmount ?? existing.minOrderAmount;
    const nextMax =
      dto.maxOrderAmount !== undefined
        ? dto.maxOrderAmount
        : existing.maxOrderAmount;
    const nextScope = dto.scope ?? existing.scope;
    const nextCats =
      dto.applicableCategoryIds !== undefined
        ? cleanIds(dto.applicableCategoryIds)
        : existing.applicableCategoryIds;
    const nextSubs =
      dto.applicableSubCategoryIds !== undefined
        ? cleanIds(dto.applicableSubCategoryIds)
        : existing.applicableSubCategoryIds;
    const nextSvcs =
      dto.applicableServiceIds !== undefined
        ? cleanIds(dto.applicableServiceIds)
        : existing.applicableServiceIds;
    const nextStarts = dto.startsAt ? new Date(dto.startsAt) : existing.startsAt;
    const nextExpires =
      dto.expiresAt !== undefined
        ? dto.expiresAt
          ? new Date(dto.expiresAt)
          : null
        : existing.expiresAt;

    this.assertCrossFieldRules({
      type: nextType,
      value: nextValue,
      minOrderAmount: nextMin,
      maxOrderAmount: nextMax,
      scope: nextScope,
      applicableCategoryIds: nextCats,
      applicableSubCategoryIds: nextSubs,
      applicableServiceIds: nextSvcs,
      startsAt: nextStarts,
      expiresAt: nextExpires,
    });

    const updated = await this.prisma.coupon.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() || null }
          : {}),
        ...(dto.badgeLabel !== undefined
          ? { badgeLabel: dto.badgeLabel?.trim() || null }
          : {}),
        type: nextType,
        value: nextValue,
        maxDiscountAmount:
          nextType === 'PERCENTAGE'
            ? dto.maxDiscountAmount !== undefined
              ? dto.maxDiscountAmount
              : existing.maxDiscountAmount
            : null,
        minOrderAmount: nextMin,
        maxOrderAmount: nextMax,
        ...(dto.perUserLimit !== undefined
          ? { perUserLimit: dto.perUserLimit }
          : {}),
        ...(dto.totalUsageLimit !== undefined
          ? { totalUsageLimit: dto.totalUsageLimit }
          : {}),
        ...(dto.firstBookingOnly !== undefined
          ? { firstBookingOnly: dto.firstBookingOnly }
          : {}),
        ...(dto.restoreOnCancel !== undefined
          ? { restoreOnCancel: dto.restoreOnCancel }
          : {}),
        ...(dto.excludeAlreadyDiscounted !== undefined
          ? { excludeAlreadyDiscounted: dto.excludeAlreadyDiscounted }
          : {}),
        scope: nextScope,
        applicableCategoryIds: nextCats,
        applicableSubCategoryIds: nextSubs,
        applicableServiceIds: nextSvcs,
        applicableCities: [],
        ...(dto.visibility !== undefined ? { visibility: dto.visibility } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        startsAt: nextStarts,
        expiresAt: nextExpires,
        ...(dto.displayOrder !== undefined
          ? { displayOrder: dto.displayOrder }
          : {}),
        version: { increment: 1 },
        updatedByAdminId: adminId,
      },
    });

    const agg = await this.prisma.couponRedemption.aggregate({
      where: { couponId: id, status: 'REDEEMED' },
      _sum: { discountAmount: true },
    });
    return this.toAdminDto(updated, agg._sum.discountAmount ?? 0);
  }

  async updateStatusAdmin(
    id: string,
    status: CouponStatus,
    adminId: string,
    expectedVersion?: number,
  ) {
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Offer not found.');
    if (expectedVersion && expectedVersion !== existing.version) {
      throw new ConflictException({
        message: 'This offer was updated by another admin. Refresh and try again.',
        errorCode: 'VERSION_CONFLICT',
      });
    }
    const updated = await this.prisma.coupon.update({
      where: { id },
      data: {
        status,
        version: { increment: 1 },
        updatedByAdminId: adminId,
      },
    });
    const agg = await this.prisma.couponRedemption.aggregate({
      where: { couponId: id, status: 'REDEEMED' },
      _sum: { discountAmount: true },
    });
    return this.toAdminDto(updated, agg._sum.discountAmount ?? 0);
  }

  async listRedemptionsAdmin(id: string, page = 1, limit = 25) {
    const coupon = await this.prisma.coupon.findUnique({
      where: { id },
      select: { id: true, code: true },
    });
    if (!coupon) throw new NotFoundException('Offer not found.');
    const take = Math.min(100, Math.max(1, limit));
    const skip = (Math.max(1, page) - 1) * take;

    const [rows, total] = await Promise.all([
      this.prisma.couponRedemption.findMany({
        where: { couponId: id },
        orderBy: { redeemedAt: 'desc' },
        skip,
        take,
        include: {
          user: { select: { id: true, name: true, phone: true } },
        },
      }),
      this.prisma.couponRedemption.count({ where: { couponId: id } }),
    ]);

    return {
      items: rows.map((r) => ({
        id: r.id,
        bookingId: r.bookingId,
        bookingNumber: r.bookingNumberSnapshot,
        userName: r.user?.name || 'Customer',
        userPhone: r.userPhoneSnapshot,
        status: r.status,
        eligibleSubtotal: r.eligibleSubtotal,
        discountAmount: r.discountAmount,
        taxBeforeCoupon: r.taxBeforeCoupon,
        taxAfterCoupon: r.taxAfterCoupon,
        finalTotalAmount: r.finalTotalAmount,
        redeemedAt: r.redeemedAt.toISOString(),
        releasedAt: r.releasedAt?.toISOString() ?? null,
        releaseReason: r.releaseReason,
      })),
      meta: {
        total,
        page: Math.max(1, page),
        limit: take,
        totalPages: Math.max(1, Math.ceil(total / take)),
      },
    };
  }

  async deleteOrArchiveAdmin(id: string, adminId: string) {
    const existing = await this.prisma.coupon.findUnique({
      where: { id },
      include: { _count: { select: { redemptions: true } } },
    });
    if (!existing) throw new NotFoundException('Offer not found.');

    if (existing._count.redemptions > 0) {
      await this.prisma.coupon.update({
        where: { id },
        data: {
          status: 'ARCHIVED',
          version: { increment: 1 },
          updatedByAdminId: adminId,
        },
      });
      return { archived: true, deleted: false, id, code: existing.code };
    }

    await this.prisma.coupon.delete({ where: { id } });
    return { archived: false, deleted: true, id, code: existing.code };
  }
}
