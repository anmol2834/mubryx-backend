import {
  Injectable,
  Inject,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  ServiceUnavailableException,
  HttpException,
  Logger,
  Optional,
} from '@nestjs/common';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';
import {
  extractCanonicalKey,
  resolveStoredMediaUrl,
} from '../../infrastructure/storage/media-key.util';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBookingDto } from './dto/create-booking.dto';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { BookingStatus, PaymentMethod } from '../../generated/prisma/client';
import { existsSync, statSync, createReadStream } from 'fs';
import { join } from 'path';
import { InvoiceService } from './invoice.service';
import { extractCityFromAddress } from '../../common/utils/geo.util';
import { calculateHaversineDistanceKm } from '../../common/utils/distance.util';
import {
  effectiveUnitPrice,
  isServiceDirectlyAvailable,
  roundCurrency,
} from '../catalog/catalog-availability.util';

// ─── Status Machine ───────────────────────────────────────────────────────────

const CANCELLABLE_STATUSES: BookingStatus[] = [
  'PENDING_MATCHING',
  'TECHNICIAN_SEARCHING',
  'PARTIALLY_ASSIGNED',
  'TECHNICIAN_ASSIGNED',
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

import * as crypto from 'crypto';

function generateBookingNumber(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  // 5-digit random suffix (10000–99999)
  const seq = String(Math.floor(Math.random() * 90000) + 10000);
  return `MBX-${yyyy}${mm}${dd}-${seq}`;
}

function generateOTP(): string {
  return crypto.randomInt(1000, 10000).toString();
}

function calculatePricing(
  items: Array<{ unitPrice: number; quantity: number }>,
) {
  const subtotal =
    Math.round(
      items.reduce((acc, i) => acc + i.unitPrice * i.quantity, 0) * 100,
    ) / 100;
  const discount = 0;
  const taxable = Math.round((subtotal - discount) * 100) / 100;
  const tax = Math.round(taxable * 0.18 * 100) / 100;
  const totalAmount = Math.round((taxable + tax) * 100) / 100;
  return { subtotal, discount, tax, totalAmount };
}

async function formatBookingResponse(
  booking: any,
  storageProvider?: StorageProvider,
  isTechnicianView: boolean = false,
) {
  const signedPhoto = await resolveStoredMediaUrl(
    storageProvider,
    booking.technician?.profilePhoto,
  );

  let signedInvoiceUrl = booking.invoiceUrl || null;
  const isInvoiceEligible = [
    'SERVICE_COMPLETED',
    'PAYMENT_PENDING',
    'COMPLETED',
  ].includes(booking.status);

  if (signedInvoiceUrl || isInvoiceEligible) {
    signedInvoiceUrl = signInvoicePath(booking.id);
  }

  const itemTechPhotoCache = new Map<string, string | null>();
  const resolveItemTechPhoto = async (rawPhoto: string | null | undefined) => {
    if (!rawPhoto) return null;
    if (itemTechPhotoCache.has(rawPhoto)) return itemTechPhotoCache.get(rawPhoto) ?? null;
    const resolved = await resolveStoredMediaUrl(storageProvider, rawPhoto);
    itemTechPhotoCache.set(rawPhoto, resolved);
    return resolved;
  };

  const isServiceFinished = [
    'SERVICE_COMPLETED',
    'PAYMENT_PENDING',
    'COMPLETED',
    'CANCELLED',
    'FAILED',
  ].includes(booking.status);

  const technicianPhone =
    isTechnicianView || !isServiceFinished
      ? booking.technician?.contact ||
        booking.technician?.phone ||
        booking.technician?.user?.phone ||
        null
      : null;

  return {
    id: booking.id,
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    bookingType: booking.bookingType,
    scheduledAt: booking.scheduledAt ?? null,
    paymentMethod: booking.paymentMethod,
    paymentStatus: booking.paymentStatus,
    invoiceNumber: booking.invoiceNumber ?? null,
    invoiceUrl: signedInvoiceUrl,
    invoiceGeneratedAt: booking.invoiceGeneratedAt ?? null,
    serviceAddress: {
      label: booking.snapshotLabel,
      completeAddress: booking.snapshotAddress,
      landmark: booking.snapshotLandmark ?? null,
      city: booking.snapshotCity ?? null,
      state: booking.snapshotState ?? null,
      postalCode: booking.snapshotPostalCode ?? null,
      latitude: booking.serviceLatitude ?? null,
      longitude: booking.serviceLongitude ?? null,
    },
    items: await Promise.all((booking.items || []).map(async (item: any) => ({
      id: item.id,
      serviceId: item.serviceId,
      title: item.serviceTitleSnapshot,
      category: item.categoryNameSnapshot ?? null,
      categoryName: item.service?.Category?.name ?? item.categoryNameSnapshot ?? null,
      categorySlug: item.service?.Category?.slug ?? null,
      categoryImage: item.service?.Category?.image ?? null,
      serviceImage: item.service?.image ?? null,
      duration: item.durationSnapshot ?? null,
      quantity: item.quantity,
      unitPrice: Math.round((item.unitPrice || 0) * 100) / 100,
      discount: Math.round((item.discount || 0) * 100) / 100,
      lineTotal: Math.round((item.lineTotal || 0) * 100) / 100,
      status: item.status,
      technicianId: item.technicianId ?? null,
      technician: item.technician
        ? {
            id: item.technician.id,
            fullName: item.technician.fullName,
            phone:
              isTechnicianView || !isServiceFinished
                ? item.technician.contact ||
                  item.technician.phone ||
                  item.technician.user?.phone ||
                  null
                : null,
            profilePhoto: await resolveItemTechPhoto(item.technician.profilePhoto),
            rating: item.technician.rating,
          }
        : null,
      assignedAt: item.assignedAt ?? null,
      acceptedAt: item.acceptedAt ?? null,
      startedAt: item.startedAt ?? null,
      completedAt: item.completedAt ?? null,
      cancelledAt: item.cancelledAt ?? null,
      cancellationReason: item.cancellationReason ?? null,
    }))),
    serviceImage: booking.items?.[0]?.service?.image ?? null,
    categoryImage: booking.items?.[0]?.service?.Category?.image ?? null,
    categorySlug: booking.items?.[0]?.service?.Category?.slug ?? null,
    categoryName: booking.items?.[0]?.service?.Category?.name ?? booking.items?.[0]?.categoryNameSnapshot ?? null,
    pricing: {
      subtotal: Math.round((booking.subtotal || 0) * 100) / 100,
      discount: Math.round((booking.discount || 0) * 100) / 100,
      tax: Math.round((booking.tax || 0) * 100) / 100,
      total: Math.round((booking.totalAmount || 0) * 100) / 100,
    },
    customerNotes: booking.customerNotes ?? null,
    technicianId: booking.technicianId ?? null,
    technician: booking.technician
      ? {
          id: booking.technician.id,
          fullName: booking.technician.fullName,
          phone: technicianPhone,
          profilePhoto: signedPhoto,
          rating: booking.technician.rating,
          experience: booking.technician.experienceYears
            ? `${booking.technician.experienceYears} yrs exp`
            : '3+ yrs exp',
          completedJobs: booking.technician.totalRatings ?? 0,
        }
      : null,
    engineer: booking.technician
      ? (() => {
          const distKm =
            typeof booking.technician.latitude === 'number' &&
            typeof booking.technician.longitude === 'number' &&
            typeof booking.serviceLatitude === 'number' &&
            typeof booking.serviceLongitude === 'number'
              ? calculateHaversineDistanceKm(
                  booking.technician.latitude,
                  booking.technician.longitude,
                  booking.serviceLatitude,
                  booking.serviceLongitude,
                )
              : null;
          return {
            id: booking.technician.id,
            name: booking.technician.fullName || 'Technician',
            photo: signedPhoto,
            profilePhoto: signedPhoto,
            phone: technicianPhone,
            rating: booking.technician.rating
              ? String(booking.technician.rating)
              : '4.9',
            completedJobs: booking.technician.totalRatings ?? 0,
            distance: distKm !== null ? `${distKm.toFixed(1)} km` : null,
            isTopRated: Number(booking.technician.rating || 0) >= 4.7,
          };
        })()
      : null,
    otp: isTechnicianView ? null : (booking.otp ?? null),
    happyCode:
      (booking.review ||
      booking.status === 'SERVICE_COMPLETED' ||
      booking.status === 'COMPLETED') &&
      (!isTechnicianView ||
        booking.status === 'SERVICE_COMPLETED' ||
        booking.status === 'COMPLETED')
        ? booking.happyCode ?? null
        : null,
    reviewRequested: Boolean(booking.reviewRequested),
    review: booking.review
      ? {
          id: booking.review.id,
          rating: booking.review.rating,
          comment: booking.review.comment,
          suggestion: booking.review.suggestion,
        }
      : null,
    customer: booking.customer
      ? {
          id: booking.customer.id,
          name: booking.customer.name,
          phone: booking.customer.phone,
          email: booking.customer.email,
        }
      : null,
    isReviewed: Boolean(booking.review),
    cancelledAt: booking.cancelledAt ?? null,
    cancellationReason: booking.cancellationReason ?? null,
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
  };
}

import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { CoverageService } from '../coverage/coverage.service';
import { CoverageChannel } from '../coverage/coverage.types';

import { withdrawDispatchOffers } from './offer-withdrawal.util';
import { DispatchService } from './dispatch.service';

import {
  invoiceResource,
  signInvoicePath,
  verifyResourceSignature,
} from '../../common/security/signed-url.util';
import { resolveOptionalBearer } from '../../common/security/optional-auth';
import { resolveBookingAccess } from '../../common/security/booking-access';
import { NotificationsService } from '../notifications/notifications.service';
import { OffersService } from '../offers/offers.service';
import { fromPaise } from '../offers/offers.utils';
// ─── Service ──────────────────────────────────────────────────────────────────

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly dispatchService: DispatchService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
    private readonly invoiceService: InvoiceService,
    private readonly coverageService: CoverageService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly offersService?: OffersService,
  ) {}

  // ─── Create Booking ─────────────────────────────────────────────────────────

  async createBooking(customerId: string, dto: CreateBookingDto) {
    this.logger.log(
      `[createBooking] Starting for customer=${customerId} idempotency=${dto.idempotencyKey}`,
    );

    // ── 1. Idempotency check ───────────────────────────────────────────────────
    const existing = await this.prisma.booking.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
      include: { items: true },
    });

    if (existing) {
      if (existing.customerId !== customerId) {
        throw new ForbiddenException(
          'Idempotency key belongs to a different customer.',
        );
      }
      this.logger.warn(
        `[createBooking] Idempotent retry detected. Returning existing booking ${existing.bookingNumber}`,
      );
      const formatted = await formatBookingResponse(existing, this.storageProvider);
      return { alreadyCreated: true, ...formatted };
    }

    // ── 2. Validate address ────────────────────────────────────────────────────
    const address = await this.prisma.customerAddress.findUnique({
      where: { id: dto.addressId },
    });

    if (!address) {
      throw new NotFoundException({
        message: 'Service address not found.',
        errorCode: 'BOOKING_ADDRESS_NOT_FOUND',
      });
    }

    if (address.customerId !== customerId) {
      throw new ForbiddenException({
        message: 'This address does not belong to your account.',
        errorCode: 'BOOKING_ADDRESS_NOT_OWNED',
      });
    }

    // ── 2b. Validate Coverage & Serviceability (Phase A & B) ───────────────────
    // Prefer authoritative verified/stored postalCode over regex on free-text address
    // (avoids random 6-digit building/phone numbers hijacking the booking's city).
    const embeddedAddressPin = address.completeAddress?.match(/\b([1-9][0-9]{5})\b/)?.[1];
    let rawPin =
      address.verifiedPostalCode ||
      address.postalCode ||
      embeddedAddressPin;

    if (!rawPin || rawPin.length !== 6) {
      const resolved = await this.coverageService.resolveAuthoritativePostalCode({
        completeAddress: address.completeAddress,
        postalCode: address.postalCode,
        latitude: address.latitude,
        longitude: address.longitude,
        city: address.city,
        state: address.state,
      });
      if (resolved?.postalCode) {
        rawPin = resolved.postalCode;
      }
    }

    const coverageEvaluation = await this.coverageService.evaluatePinCoverage(
      rawPin || '',
      CoverageChannel.RETAIL,
    );

    const isOutsideCoverage = !coverageEvaluation.isServiceable;
    if (isOutsideCoverage) {
      this.logger.log(
        `[createBooking] Booking accepted OUTSIDE standard coverage for customer=${customerId} PIN=${rawPin}. Nearby verified technicians within 25km will be dispatched for exceptional acceptance.`,
      );
    }

    // ── 3. Validate schedule ───────────────────────────────────────────────────
    let scheduledAt: Date | null = null;

    if (dto.bookingType === 'SCHEDULED') {
      if (!dto.scheduledAt) {
        throw new BadRequestException({
          message: 'scheduledAt is required for SCHEDULED bookings.',
          errorCode: 'BOOKING_INVALID_SCHEDULE',
        });
      }
      scheduledAt = new Date(dto.scheduledAt);
      if (scheduledAt <= new Date()) {
        throw new BadRequestException({
          message: 'Scheduled time must be in the future.',
          errorCode: 'BOOKING_INVALID_SCHEDULE',
        });
      }
    }

    // ── 4-6. Generate candidate booking number & resolve coordinates ─────────
    let bookingNumber = generateBookingNumber();
    let attempts = 0;

    while (attempts < 5) {
      const collision = await this.prisma.booking.findUnique({
        where: { bookingNumber },
      });
      if (!collision) break;
      bookingNumber = generateBookingNumber();
      attempts++;
    }

    // Auto-heal missing or cross-city mismatched service coordinates from PostalDirectory or CityDirectory
    let serviceLat = address.latitude ?? null;
    let serviceLng = address.longitude ?? null;
    let serviceCity = address.city?.trim() || extractCityFromAddress(address) || null;

    if (rawPin) {
      const postalRec = await this.prisma.postalDirectory.findFirst({
        where: { postalCode: rawPin },
        include: { primaryCity: true },
      });

      if (postalRec?.primaryCity?.name) {
        serviceCity = postalRec.primaryCity.name;
      } else if (postalRec?.postalDistrict) {
        serviceCity = postalRec.postalDistrict;
      }

      const centerLat = postalRec?.latitude ?? postalRec?.primaryCity?.centerLat ?? null;
      const centerLng = postalRec?.longitude ?? postalRec?.primaryCity?.centerLng ?? null;

      if (centerLat && centerLng) {
        if (!serviceLat || !serviceLng || (serviceLat === 0 && serviceLng === 0)) {
          serviceLat = centerLat;
          serviceLng = centerLng;
        } else {
          const discrepancyKm = calculateHaversineDistanceKm(serviceLat, serviceLng, centerLat, centerLng);
          if (discrepancyKm > 50.0) {
            // Preserve the customer's explicit GPS pin instead of silently teleporting
            // the booking to a postal/city centroid due to an address PIN typo.
            this.logger.warn(
              `[createBooking] Customer GPS (${serviceLat}, ${serviceLng}) differs by ${discrepancyKm.toFixed(1)}km from PIN ${rawPin} center (${centerLat}, ${centerLng}); preserving explicit GPS coordinates.`,
            );
          }
        }
      }
    }

    if ((!serviceLat || !serviceLng) && coverageEvaluation.cityId) {
      const cityRec = await this.prisma.cityDirectory.findUnique({
        where: { id: coverageEvaluation.cityId },
      });
      if (cityRec?.centerLat && cityRec?.centerLng) {
        serviceLat = cityRec.centerLat;
        serviceLng = cityRec.centerLng;
        if (!serviceCity && cityRec.name) serviceCity = cityRec.name;
      }
    }

    if (serviceLat && serviceLng && (!address.latitude || !address.longitude)) {
      this.prisma.customerAddress
        .update({
          where: { id: address.id },
          data: { latitude: serviceLat, longitude: serviceLng, city: serviceCity, postalCode: rawPin },
        })
        .catch(() => {});
    }

    // ── 7. Transactional cart revalidation, pricing & booking creation ───────
    // Reading cart, validating effective availability, and computing authoritative
    // prices INSIDE the transaction prevents races with concurrent admin edits.
    let newBooking: any;

    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        const cart = await tx.cart.findFirst({
          where: { customerId, status: 'ACTIVE' },
          include: {
            items: {
              include: {
                service: {
                  include: {
                    Category: {
                      select: {
                        id: true,
                        name: true,
                        isActive: true,
                        parent: { select: { id: true, isActive: true } },
                      },
                    },
                    subCategory: {
                      select: {
                        id: true,
                        isActive: true,
                        parent: { select: { id: true, isActive: true } },
                      },
                    },
                    parent: {
                      select: { id: true, isActive: true },
                    },
                  },
                },
              },
              orderBy: { createdAt: 'asc' },
            },
          },
        });

        if (!cart || cart.items.length === 0) {
          const retryExisting = await tx.booking.findUnique({
            where: { idempotencyKey: dto.idempotencyKey },
            include: { items: true },
          });
          if (retryExisting && retryExisting.customerId === customerId) {
            return { alreadyCreated: true as const, booking: retryExisting };
          }
          throw new BadRequestException({
            message: 'Your cart is empty. Please add services before booking.',
            errorCode: 'BOOKING_CART_EMPTY',
          });
        }

        const unavailableServices = cart.items.filter(
          (i) => !isServiceDirectlyAvailable(i.service),
        );
        if (unavailableServices.length > 0) {
          const names = unavailableServices
            .map((i) => i.service?.title ?? i.serviceId)
            .join(', ');
          throw new BadRequestException({
            message: `The following services are no longer available: ${names}. Please remove them from your cart.`,
            errorCode: 'BOOKING_SERVICE_UNAVAILABLE',
          });
        }

        const priceChanges: Array<{
          serviceId: string;
          title: string;
          previousUnitPrice: number;
          currentUnitPrice: number;
        }> = [];

        const pricedItems = cart.items.map((item) => {
          const unitPrice = effectiveUnitPrice(item.service.price, item.service.discountPrice);
          const storedPrice = roundCurrency(item.unitPrice ?? unitPrice);
          const isAlreadyDiscounted =
            item.service.discountPrice !== null &&
            item.service.discountPrice !== undefined &&
            Number.isFinite(item.service.discountPrice) &&
            item.service.discountPrice < item.service.price;
          if (Math.abs(storedPrice - unitPrice) > 0.005) {
            priceChanges.push({
              serviceId: item.serviceId,
              title: item.service.title,
              previousUnitPrice: storedPrice,
              currentUnitPrice: unitPrice,
            });
          }
          return {
            serviceId: item.serviceId,
            serviceTitleSnapshot: item.service.title,
            categoryNameSnapshot: item.service.Category?.name ?? null,
            categoryIdSnapshot: item.service.categoryId,
            subCategoryIdSnapshot: item.service.subCategoryId ?? null,
            durationSnapshot: item.service.duration ?? null,
            quantity: item.quantity,
            unitPrice,
            discount: 0,
            lineTotal: roundCurrency(unitPrice * item.quantity),
            _isAlreadyDiscounted: isAlreadyDiscounted,
            _cartItemId: item.id,
          };
        });

        let pricing = calculatePricing(pricedItems);
        let appliedCouponId: string | null = null;
        let appliedCouponCode: string | null = null;
        let commitCouponRedemption:
          | ((bookingId: string, bookingNumber: string) => Promise<void>)
          | null = null;
        let perItemDiscountPaise: Record<string, number> = {};

        const requestedCouponCode = (
          dto.couponCode?.trim() ||
          cart.appliedCouponCode?.trim() ||
          ''
        ).toUpperCase();

        if (requestedCouponCode && this.offersService) {
          const customerRow = await tx.user.findUnique({
            where: { id: customerId },
            select: { id: true, phone: true },
          });
          if (!customerRow) {
            throw new BadRequestException({
              message: 'Customer account not found.',
              errorCode: 'CUSTOMER_NOT_FOUND',
            });
          }

          const prepared = await this.offersService.lockAndPrepareRedemptionInTx(
            tx,
            {
              rawCode: requestedCouponCode,
              userId: customerRow.id,
              userPhone: customerRow.phone,
              city: serviceCity,
              lines: pricedItems.map((pi) => ({
                id: pi._cartItemId,
                serviceId: pi.serviceId,
                categoryId: pi.categoryIdSnapshot,
                subCategoryId: pi.subCategoryIdSnapshot,
                quantity: pi.quantity,
                unitPrice: pi.unitPrice,
                isAlreadyDiscounted: pi._isAlreadyDiscounted,
              })),
            },
          );
          appliedCouponId = prepared.coupon.id;
          appliedCouponCode = prepared.coupon.code;
          perItemDiscountPaise = prepared.breakdown.perItemDiscountPaise;
          commitCouponRedemption = prepared.commitRedemption;
          pricing = {
            subtotal: prepared.breakdown.fullSubtotal,
            discount: prepared.breakdown.discountAmount,
            tax: prepared.breakdown.taxAfterCoupon,
            totalAmount: prepared.breakdown.finalTotalAmount,
          };
        }

        if (
          (dto.expectedSubtotal !== undefined &&
            Math.abs(dto.expectedSubtotal - pricing.subtotal) > 0.01) ||
          (dto.expectedTotalAmount !== undefined &&
            Math.abs(dto.expectedTotalAmount - pricing.totalAmount) > 0.01)
        ) {
          throw new ConflictException({
            message: 'Service prices or offer discounts changed since you reviewed your cart. Please confirm the updated total before booking.',
            errorCode: 'BOOKING_PRICE_CHANGED',
            priceChanged: true,
            previousTotal: dto.expectedTotalAmount ?? dto.expectedSubtotal ?? null,
            currentSubtotal: pricing.subtotal,
            currentDiscount: pricing.discount,
            currentTotal: pricing.totalAmount,
            changes: priceChanges,
          });
        }

        this.logger.log(
          `[createBooking] Creating booking ${bookingNumber} with ${pricedItems.length} items. Subtotal=₹${pricing.subtotal} Discount=₹${pricing.discount} Total=₹${pricing.totalAmount}${appliedCouponCode ? ` Coupon=${appliedCouponCode}` : ''}`,
        );

        // a. Create booking
        const booking = await tx.booking.create({
          data: {
            bookingNumber,
            customerId,
            addressId: dto.addressId,
            idempotencyKey: dto.idempotencyKey,

            // Address snapshot (immutable)
            snapshotLabel: address.label,
            snapshotAddress: address.completeAddress,
            snapshotLandmark: address.landmark ?? null,
            snapshotCity: serviceCity,
            snapshotState: address.state?.trim() ?? null,
            snapshotPostalCode: rawPin || address.postalCode?.trim() || null,
            serviceLatitude: serviceLat,
            serviceLongitude: serviceLng,

            // Authoritative Coverage Snapshot (Phase A/B)
            servicePostalCode: coverageEvaluation.postalCode || rawPin || null,
            serviceCityId: coverageEvaluation.cityId ?? null,
            coverageRevisionId: coverageEvaluation.revisionId ?? null,
            coverageStatus: isOutsideCoverage ? 'UNAVAILABLE' : (coverageEvaluation.status as any),
            coverageResolutionProvenance: 'POSTAL_EXACT',

            // Customer current GPS (optional, separate from service location)
            customerCurrentLat: dto.customerCurrentLocation?.latitude ?? null,
            customerCurrentLng: dto.customerCurrentLocation?.longitude ?? null,

            // Schedule
            bookingType: dto.bookingType ?? 'ASAP',
            scheduledAt,

            // Status
            status: 'TECHNICIAN_SEARCHING',

            // Payment
            paymentMethod: dto.paymentMethod,
            paymentStatus: 'PENDING',

            // Pricing
            subtotal: pricing.subtotal,
            discount: pricing.discount,
            tax: pricing.tax,
            totalAmount: pricing.totalAmount,
            couponId: appliedCouponId,
            couponCode: appliedCouponCode,
            otp: generateOTP(),

            // Notes
            customerNotes: isOutsideCoverage
              ? `[OUT_OF_STANDARD_COVERAGE] ${dto.notes || ''}`.trim()
              : (dto.notes ?? null),
          },
          include: { items: true },
        });

        // b. Create booking items (immutable price, pro-rata coupon discount & classification snapshots)
        await tx.bookingItem.createMany({
          data: pricedItems.map((item) => {
            const { _isAlreadyDiscounted, _cartItemId, ...persistItem } = item;
            const itemDiscount = fromPaise(perItemDiscountPaise[_cartItemId] ?? 0);
            return {
              bookingId: booking.id,
              status: 'TECHNICIAN_SEARCHING',
              ...persistItem,
              discount: itemDiscount,
              lineTotal: roundCurrency(Math.max(0, persistItem.lineTotal - itemDiscount)),
            };
          }),
        });

        // b2. Record immutable coupon redemption inside the same ACID transaction
        if (commitCouponRedemption) {
          await commitCouponRedemption(booking.id, bookingNumber);
        }

        // c. Initial status history entry
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: booking.id,
            fromStatus: null,
            toStatus: 'TECHNICIAN_SEARCHING',
            changedBy: customerId,
            changedByType: 'CUSTOMER',
            reason: 'Booking created',
            metadata: {
              bookingNumber,
              itemCount: pricedItems.length,
              ...(appliedCouponCode ? { couponCode: appliedCouponCode, discount: pricing.discount } : {}),
            },
          },
        });

        // d. Convert cart: delete items + clear coupon + mark cart as CONVERTED
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
        await tx.cart.update({
          where: { id: cart.id },
          data: {
            status: 'CONVERTED',
            appliedCouponId: null,
            appliedCouponCode: null,
            lastActivityAt: new Date(),
          },
        });

        // Return complete booking with items from inside transaction
        const fullBookingTx = await tx.booking.findUnique({
          where: { id: booking.id },
          include: { items: true },
        });

        return { alreadyCreated: false as const, booking: fullBookingTx };
      }, { timeout: 15000 });

      if (txResult.alreadyCreated) {
        this.logger.warn(
          `[createBooking] Concurrent idempotency retry detected on empty cart. Returning existing booking ${txResult.booking.bookingNumber}`,
        );
        const formatted = await formatBookingResponse(txResult.booking, this.storageProvider);
        return { alreadyCreated: true, ...formatted };
      }
      newBooking = txResult.booking;
    } catch (err: any) {
      this.logger.error(
        `[createBooking] Transaction failed for customer=${customerId}: ${err?.message}`,
        err?.stack,
      );

      // Prisma unique constraint violation → idempotency race condition
      if (err?.code === 'P2002') {
        const retryExisting = await this.prisma.booking.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
          include: { items: true },
        });
        if (retryExisting) {
          const formatted = await formatBookingResponse(
            retryExisting,
            this.storageProvider,
          );
          return {
            alreadyCreated: true,
            ...formatted,
          };
        }
      }

      if (err instanceof HttpException) {
        throw err;
      }

      throw new InternalServerErrorException({
        message: 'Your booking could not be created. Please try again.',
        errorCode: 'BOOKING_CREATION_FAILED',
      });
    }

    this.logger.log(
      `[createBooking] SUCCESS. booking=${bookingNumber} customer=${customerId}`,
    );

    const formatted = await formatBookingResponse(
      newBooking,
      this.storageProvider,
    );

    // Emit real-time event after DB transaction successfully commits
    this.realtimeService.emitBookingEvent(
      newBooking.id,
      REALTIME_EVENTS.BOOKING.CREATED,
      {
        bookingId: newBooking.id,
        bookingNumber: newBooking.bookingNumber,
        customerId: newBooking.customerId,
        status: newBooking.status,
        otp: newBooking.otp,
        totalAmount: newBooking.totalAmount,
        serviceAddress: {
          label: newBooking.snapshotLabel,
          completeAddress: newBooking.snapshotAddress,
          city: newBooking.snapshotCity,
          latitude: newBooking.serviceLatitude,
          longitude: newBooking.serviceLongitude,
        },
        updatedAt: newBooking.updatedAt.toISOString(),
      },
    );

    // Fire and forget dispatch engine
    this.dispatchService.dispatchBooking(newBooking.id).catch((err) => {
      this.logger.error(
        `[createBooking] Dispatch engine failed for booking=${newBooking.id}`,
        err?.stack,
      );
    });

    // Invalidate customer active cart cache in Redis immediately
    this.redis.del(`cart:user:${customerId}`).catch(() => {});

    // Invalidate customer bookings cache
    this.invalidateCustomerBookingsCache(customerId).catch(() => {});

    return formatted;
  }

  // ─── List Bookings ──────────────────────────────────────────────────────────

  async invalidateCustomerBookingsCache(customerId: string) {
    try {
      await Promise.all([
        this.redis.del(`booking:customer:${customerId}:all`),
        this.redis.del(`booking:customer:${customerId}:upcoming`),
        this.redis.del(`booking:customer:${customerId}:completed`),
        typeof (this.redis as any).delByPattern === 'function'
          ? (this.redis as any).delByPattern(`booking:customer:${customerId}:detail:*`)
          : Promise.resolve(),
      ]);
    } catch {
      // Non-critical
    }
  }

  async getBookings(
    customerId: string,
    filter?: {
      status?: BookingStatus;
      tab?: 'upcoming' | 'completed';
    },
  ) {
    const cacheKey = `booking:customer:${customerId}:${filter?.tab || filter?.status || 'all'}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis read fallback
    }

    const where: any = { customerId };

    if (filter?.status) {
      where.status = filter.status;
    } else if (filter?.tab === 'upcoming') {
      where.status = {
        in: [
          'PENDING_MATCHING',
          'TECHNICIAN_SEARCHING',
          'PARTIALLY_ASSIGNED',
          'TECHNICIAN_ASSIGNED',
          'TECHNICIAN_ACCEPTED',
          'TECHNICIAN_ON_THE_WAY',
          'TECHNICIAN_ARRIVED',
          'SERVICE_STARTED',
          'PAYMENT_PENDING',
        ] as BookingStatus[],
      };
    } else if (filter?.tab === 'completed') {
      where.status = {
        in: [
          'SERVICE_COMPLETED',
          'COMPLETED',
          'CANCELLED',
          'FAILED',
        ] as BookingStatus[],
      };
    }

    const bookings = await this.prisma.booking.findMany({
      where,
      include: {
        items: {
          include: {
            service: { include: { Category: true } },
            technician: { include: { user: true } },
          },
        },
        technician: { include: { user: true } },
        review: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    const formatted = await Promise.all(
      bookings.map(async (b) => {
        const isTerminal = [
          'SERVICE_COMPLETED',
          'COMPLETED',
          'CANCELLED',
          'FAILED',
        ].includes(b.status);

        if (!b.otp && !isTerminal) {
          const generatedOtp = generateOTP();
          await this.prisma.booking.update({
            where: { id: b.id },
            data: { otp: generatedOtp },
          }).catch(() => {});
          b.otp = generatedOtp;
        }

        const isReviewReq =
          b.status === 'SERVICE_STARTED'
            ? await this.redis
                .get(`booking:review_requested:${b.id}`)
                .catch(() => null)
            : null;
        (b as any).reviewRequested = Boolean(isReviewReq === 'true');
        return formatBookingResponse(b, this.storageProvider);
      }),
    );

    try {
      await this.redis.set(cacheKey, JSON.stringify(formatted), 120);
    } catch {
      // Non-critical
    }

    return formatted;
  }

  // ─── Get Booking By ID ──────────────────────────────────────────────────────

  async getBookingById(customerId: string, bookingId: string) {
    const customerCacheKey = `booking:customer:${customerId}:detail:${bookingId}`;
    try {
      const cached = await this.redis.get(customerCacheKey);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {
      // Redis read fallback
    }

    let booking = await this.prisma.booking.findFirst({
      where: {
        OR: [
          { id: bookingId },
          { bookingNumber: bookingId },
        ],
      },
      include: {
        items: {
          include: {
            service: { include: { Category: true } },
            technician: { include: { user: true } },
          },
        },
        technician: { include: { user: true } },
        review: true,
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!booking) {
      throw new NotFoundException({
        message: 'Booking not found.',
        errorCode: 'BOOKING_NOT_FOUND',
      });
    }

    // Ensure booking always has a valid Start OTP
    if (!booking.otp) {
      const generatedOtp = generateOTP();
      await this.prisma.booking.update({
        where: { id: booking.id },
        data: { otp: generatedOtp },
      }).catch(() => {});
      booking.otp = generatedOtp;
    }

    let isTechnicianCaller = false;
    if (booking.customerId !== customerId) {
      // Allow access if caller is the assigned technician
      const techProfile = await this.prisma.technicianProfile.findUnique({
        where: { userId: customerId },
      });
      const isAssigned =
        techProfile &&
        (booking.technicianId === techProfile.id ||
          booking.technician?.userId === customerId ||
          booking.items?.some((i: any) => i.technicianId === techProfile.id));

      if (!isAssigned) {
        throw new ForbiddenException({
          message: 'You do not have access to this booking.',
          errorCode: 'BOOKING_ACCESS_DENIED',
        });
      }
      isTechnicianCaller = true;
    }

    const isReviewReq = await this.redis.get(`booking:review_requested:${booking.id}`).catch(() => null);
    (booking as any).reviewRequested = Boolean(isReviewReq === 'true');

    const formatted = await formatBookingResponse(
      booking,
      this.storageProvider,
      isTechnicianCaller,
    );
    const result = {
      ...formatted,
      statusHistory: booking.statusHistory.map((h: any) => ({
        fromStatus: h.fromStatus,
        toStatus: h.toStatus,
        reason: h.reason,
        createdAt: h.createdAt,
      })),
    };

    if (!isTechnicianCaller) {
      this.redis.set(customerCacheKey, JSON.stringify(result), 30).catch(() => {});
      if (booking.id !== bookingId) {
        this.redis
          .set(`booking:customer:${customerId}:detail:${booking.id}`, JSON.stringify(result), 30)
          .catch(() => {});
      }
    }

    return result;
  }

  // ─── Cancel Booking ─────────────────────────────────────────────────────────

  async cancelBooking(
    customerId: string,
    bookingId: string,
    dto?: CancelBookingDto,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { items: true },
    });

    if (!booking) {
      throw new NotFoundException({
        message: 'Booking not found.',
        errorCode: 'BOOKING_NOT_FOUND',
      });
    }

    if (booking.customerId !== customerId) {
      throw new ForbiddenException({
        message: 'You do not have access to this booking.',
        errorCode: 'BOOKING_ACCESS_DENIED',
      });
    }

    if (!CANCELLABLE_STATUSES.includes(booking.status)) {
      throw new ConflictException({
        message: `Booking cannot be cancelled in status: ${booking.status}.`,
        errorCode: 'BOOKING_CANNOT_CANCEL',
      });
    }

    const previousStatus = booking.status;

    await this.prisma.$transaction(async (tx) => {
      const updateResult = await tx.booking.updateMany({
        where: {
          id: bookingId,
          status: { in: CANCELLABLE_STATUSES },
        },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: dto?.reason ?? 'Cancelled by customer',
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException({
          message: 'Booking cannot be cancelled in its current state.',
          errorCode: 'BOOKING_CANNOT_CANCEL',
        });
      }

      await tx.bookingItem.updateMany({
        where: { bookingId },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: dto?.reason ?? 'Cancelled by customer',
        },
      });

      await tx.bookingDispatch.updateMany({
        where: {
          bookingId,
          status: { in: ['OFFERED', 'VIEWED'] },
        },
        data: {
          status: 'SUPERSEDED',
        },
      });

      if (this.offersService) {
        await this.offersService.releaseOnCancelInTx(
          tx,
          bookingId,
          previousStatus,
          dto?.reason ?? 'Cancelled by customer',
        );
      }

      await tx.bookingStatusHistory.create({
        data: {
          bookingId,
          fromStatus: previousStatus,
          toStatus: 'CANCELLED',
          changedBy: customerId,
          changedByType: 'CUSTOMER',
          reason: dto?.reason ?? 'Cancelled by customer',
        },
      });
    });

    this.logger.log(
      `[cancelBooking] booking=${booking.bookingNumber} cancelled by customer=${customerId}`,
    );

    const updated = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { items: true },
    });

    const formatted = await formatBookingResponse(
      updated,
      this.storageProvider,
    );

    // Emit real-time cancellation + status_changed events after DB transaction commits
    const cancelPayload = {
      bookingId,
      bookingNumber: booking.bookingNumber,
      customerId: booking.customerId,
      technicianId: booking.technicianId,
      status: 'CANCELLED',
      previousStatus,
      updatedAt: new Date().toISOString(),
    };
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.STATUS_CHANGED,
      cancelPayload,
    );
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.CANCELLED,
      cancelPayload,
    );

    // Technicians still holding the request (searching phase) are not in the
    // booking room — pull the modal/notification from their dashboards too.
    void withdrawDispatchOffers(
      this.prisma,
      this.realtimeService,
      { bookingId, reason: 'BOOKING_CANCELLED' },
      this.notificationsService,
    );

    return formatted;
  }

  // ─── Technician Booking View ─────────────────────────────────────────────────
  // Used by the notification-tap flow: technician reads bookingId from FCM payload
  // and fetches current authoritative state. Authorized by BookingDispatch record.

  async getBookingForTechnician(userId: string, bookingId: string) {
    // 1. Resolve technician profile from JWT userId
    const technician = await this.prisma.technicianProfile.findUnique({
      where: { userId },
    });

    if (!technician) {
      throw new ForbiddenException({
        message: 'Technician profile not found.',
        errorCode: 'TECHNICIAN_NOT_FOUND',
      });
    }

    // 2. Load the booking with all required relations
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        customer: true,
        address: true,
        items: {
          include: {
            service: { include: { Category: true } },
            technician: { include: { user: true } },
            dispatches: {
              where: { technicianId: technician.id },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
        technician: { include: { user: true } },
      },
    });

    if (!booking) {
      throw new NotFoundException({
        message: 'Booking not found.',
        errorCode: 'BOOKING_NOT_FOUND',
      });
    }

    // 3. Authorization: technician must have at least one BookingDispatch for this booking
    const dispatch = await this.prisma.bookingDispatch.findFirst({
      where: {
        bookingId,
        technicianId: technician.id,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!dispatch) {
      throw new ForbiddenException({
        message: 'You are not authorized to view this booking.',
        errorCode: 'BOOKING_ACCESS_DENIED',
      });
    }

    // 4. Return technician-safe booking view
    // Include dispatch status so the frontend knows whether acceptance is still possible
    const formatted = await formatBookingResponse(
      booking,
      this.storageProvider,
      true,
    );

    return {
      ...formatted,
      // Technician-specific dispatch context
      dispatchStatus: dispatch.status,
      dispatchExpiresAt: dispatch.expiresAt,
      dispatchId: dispatch.id,
      // Normalised fields consumed by IncomingBookingModal
      serviceSummary:
        booking.items[0]?.serviceTitleSnapshot ?? 'Service Request',
      totalAmount: booking.totalAmount,
      distanceKm: dispatch.distanceKm,
      customerArea: booking.snapshotCity ?? 'Nearby',
      bookingItemId:
        booking.items.find(
          (i) => i.dispatches?.[0]?.technicianId === technician.id,
        )?.id ??
        booking.items[0]?.id ??
        null,
    };
  }

  /**
   * Enterprise-Grade Resilient Invoice Streamer.
   * Delivers downloadable legal tax invoice PDFs directly to browser / mobile.
   * Auto-generates invoice on-the-fly if missing, resolves local disk mirror,
   * and sets Content-Disposition: attachment for immediate automatic download.
   */
  /**
   * Streams the tax invoice PDF. Reachable without a session so it can open in
   * a browser, but ONLY with
   *   - a valid signed link (?exp=&sig= issued by signInvoicePath), or
   *   - a session-bound Bearer token of the customer, an assigned technician
   *     or an admin.
   * Invoices are never generated for bookings whose service is not finished.
   */
  async getSignedInvoiceLink(user: any, bookingIdOrNumber: string) {
    const userId = user?.userId || user?.sub || user?.id;
    const booking = await this.prisma.booking.findFirst({
      where: {
        OR: [{ id: bookingIdOrNumber }, { bookingNumber: bookingIdOrNumber }],
      },
      select: { id: true, status: true, invoiceNumber: true, invoiceUrl: true },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const access = await resolveBookingAccess(
      this.prisma,
      { userId, role: user?.role, roles: user?.roles },
      booking.id,
    );
    if (!access) {
      throw new ForbiddenException('Not authorized to access this invoice');
    }

    const invoiceEligible = [
      'SERVICE_COMPLETED',
      'PAYMENT_PENDING',
      'COMPLETED',
    ].includes(booking.status as string);
    if (!invoiceEligible && !booking.invoiceUrl) {
      throw new NotFoundException('Invoice is not available for this booking yet.');
    }

    return {
      bookingId: booking.id,
      invoiceNumber: booking.invoiceNumber,
      invoiceUrl: signInvoicePath(booking.id),
    };
  }

  async streamInvoice(
    bookingIdOrNumber: string,
    res: any,
    auth: { exp?: string; sig?: string; authorization?: string } = {},
  ) {
    const booking = await this.prisma.booking.findFirst({
      where: {
        OR: [
          { id: bookingIdOrNumber },
          { bookingNumber: bookingIdOrNumber },
        ],
      },
      include: {
        customer: true,
        technician: true,
        items: true,
      },
    });

    const notFound = () =>
      new NotFoundException('Tax invoice document could not be retrieved.');

    if (!booking) {
      throw notFound();
    }

    let authorized =
      Boolean(auth.sig) &&
      verifyResourceSignature(invoiceResource(booking.id), auth.exp, auth.sig);
    if (!authorized && auth.authorization) {
      const identity = await resolveOptionalBearer(
        auth.authorization,
        this.prisma,
        this.redis,
      );
      authorized = Boolean(
        identity && (await resolveBookingAccess(this.prisma, identity, booking.id)),
      );
    }
    if (!authorized) {
      // Same response as a missing booking: do not confirm the id exists.
      throw notFound();
    }

    const invoiceEligible = ['SERVICE_COMPLETED', 'PAYMENT_PENDING', 'COMPLETED'].includes(
      booking.status as string,
    );
    if (!invoiceEligible && !booking.invoiceUrl) {
      throw notFound();
    }

    let invoiceNumber = booking.invoiceNumber;
    let invoiceUrl = booking.invoiceUrl;

    // Generate invoice once if never created yet
    if (!invoiceUrl || !invoiceNumber) {
      const generated = await this.invoiceService.generateAndUploadInvoice(booking.id);
      invoiceNumber = generated.invoiceNumber;
      invoiceUrl = generated.invoiceUrl;
      // Reload stored key in Booking
      const fresh = await this.prisma.booking.findUnique({
        where: { id: booking.id },
        select: { invoiceUrl: true, invoiceNumber: true },
      });
      if (fresh?.invoiceUrl) invoiceUrl = fresh.invoiceUrl;
      if (fresh?.invoiceNumber) invoiceNumber = fresh.invoiceNumber;
    }

    const filename = `${invoiceNumber || 'INV-' + booking.bookingNumber}.pdf`;
    const sendInvoiceHeaders = (size?: number) => {
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (typeof size === 'number' && Number.isFinite(size)) {
        headers['Content-Length'] = size;
      }
      res.raw.writeHead(200, headers);
    };

    const candidateKeys = [
      extractCanonicalKey(invoiceUrl),
      invoiceNumber ? `invoices/${booking.id}/${invoiceNumber}.pdf` : null,
      `invoices/${booking.id}/INV-${booking.bookingNumber}.pdf`,
    ].filter((v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx);

    // 1. Authoritative destination-first read via StorageProvider (S3 -> legacy local fallback on 404 inside provider)
    if (this.storageProvider) {
      for (const key of candidateKeys) {
        try {
          if (typeof this.storageProvider.getObjectStream === 'function') {
            const objStream = await this.storageProvider.getObjectStream(key);
            if (objStream?.stream) {
              sendInvoiceHeaders(objStream.contentLength);
              return objStream.stream.pipe(res.raw);
            }
          } else if (typeof this.storageProvider.getObjectBuffer === 'function') {
            const buf = await this.storageProvider.getObjectBuffer(key);
            if (buf) {
              sendInvoiceHeaders(buf.length);
              return res.raw.end(buf);
            }
          }
        } catch (storageErr: any) {
          this.logger.error(
            `Storage error streaming invoice ${booking.id} (key=${key}): ${storageErr?.message}`,
          );
          throw new ServiceUnavailableException(
            'Invoice storage is temporarily unavailable. Please try again shortly.',
          );
        }
      }
    }

    // 2. Direct local disk check (for providers without getObjectBuffer/getObjectStream)
    const candidatePaths = [
      invoiceNumber ? join(process.cwd(), 'public', 'uploads', 'invoices', booking.id, `${invoiceNumber}.pdf`) : null,
      join(process.cwd(), 'public', 'uploads', 'invoices', booking.id, `INV-${booking.bookingNumber}.pdf`),
      invoiceUrl && invoiceUrl.includes('/public/uploads/')
        ? join(process.cwd(), 'public', 'uploads', invoiceUrl.substring(invoiceUrl.indexOf('/public/uploads/') + '/public/uploads/'.length))
        : null,
    ].filter(Boolean) as string[];

    for (const localPath of candidatePaths) {
      if (existsSync(localPath)) {
        const stat = statSync(localPath);
        sendInvoiceHeaders(stat.size);
        return createReadStream(localPath).pipe(res.raw);
      }
    }

    throw new NotFoundException('Tax invoice document could not be retrieved.');
  }
}

