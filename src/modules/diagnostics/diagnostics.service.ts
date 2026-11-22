import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateOrUpdateDiagnosticDto, DiagnosticSubmissionMode } from './dto/create-diagnostic.dto';
import {
  ApplianceCategory,
  DataQualityStatus,
  DiagnosisCertainty,
  AgeSource,
  EvidenceType,
  BookingStatus,
  BookingItemStatus,
} from '../../generated/prisma/client';
import { UserRole } from '../../common/enums/user-role.enum';
import {
  TAXONOMY_VERSION,
  APPLIANCE_SYMPTOMS,
  APPLIANCE_FINDINGS,
  APPLIANCE_FAULTS,
  COMMON_ROOT_CAUSES,
  COMMON_RESOLUTIONS,
  CATEGORY_MEASUREMENTS,
  validateTaxonomyCompatibility,
  getTaxonomyForCategory,
} from './constants/taxonomy.constant';

@Injectable()
export class DiagnosticsService {
  private readonly logger = new Logger(DiagnosticsService.name);

  // Minimum cohort threshold for privacy and statistical validity
  private readonly MIN_PUBLIC_COHORT_SIZE = 20;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Generates a keyed HMAC for internal serial number deduplication
   * without storing or exposing raw serial numbers in research datasets.
   * In production, SERIAL_HMAC_SECRET is mandatory.
   */
  hashSerialNumber(serialNumber?: string): string | null {
    if (!serialNumber?.trim()) return null;
    const secret = process.env.SERIAL_HMAC_SECRET;
    if (!secret && process.env.NODE_ENV === 'production') {
      throw new Error('FATAL: SERIAL_HMAC_SECRET environment variable is mandatory in production.');
    }
    const key = secret || process.env.OTP_HASH_SECRET || 'mubryx_serial_internal_hmac_key';
    return crypto.createHmac('sha256', key).update(serialNumber.trim().toUpperCase()).digest('hex');
  }

  /**
   * Resolves a brand name to a canonical Brand record.
   * Matches by exact normalized slug or registered aliases.
   */
  async resolveBrand(brandInput: string): Promise<string> {
    const raw = brandInput.trim();
    const slug = raw.toLowerCase().replace(/[^a-z0-9]/g, '');

    // 1. Search by exact slug
    let brand = await this.prisma.brand.findUnique({
      where: { normalizedSlug: slug },
    });

    if (brand) return brand.id;

    // 2. Search in registered aliases
    brand = await this.prisma.brand.findFirst({
      where: {
        aliases: { has: raw },
      },
    });

    if (brand) return brand.id;

    // 3. Fallback: Search case-insensitive name
    brand = await this.prisma.brand.findFirst({
      where: {
        name: { equals: raw, mode: 'insensitive' },
      },
    });

    if (brand) return brand.id;

    // 4. Default to 'Other' or create a normalized entry
    let otherBrand = await this.prisma.brand.findUnique({
      where: { normalizedSlug: 'other' },
    });

    if (!otherBrand) {
      otherBrand = await this.prisma.brand.create({
        data: {
          name: 'Other',
          normalizedSlug: 'other',
          aliases: ['Generic', 'Unbranded', 'Local'],
        },
      });
    }

    return otherBrand.id;
  }

  /**
   * Seed essential canonical brands if table is empty.
   */
  async seedStandardBrands(): Promise<void> {
    const standardBrands = [
      { name: 'Daikin', slug: 'daikin', aliases: ['Daikin India', 'Daikin Airconditioning'] },
      { name: 'LG', slug: 'lg', aliases: ['LG Electronics', 'L.G.', 'LG India'] },
      { name: 'Voltas', slug: 'voltas', aliases: ['Voltas Beko', 'Tata Voltas'] },
      { name: 'Samsung', slug: 'samsung', aliases: ['Samsung India', 'Samsung Electronics'] },
      { name: 'IFB', slug: 'ifb', aliases: ['IFB Appliances', 'IFB Industries'] },
      { name: 'Whirlpool', slug: 'whirlpool', aliases: ['Whirlpool of India'] },
      { name: 'Bosch', slug: 'bosch', aliases: ['Bosch Home Appliances', 'BSH'] },
      { name: 'Blue Star', slug: 'bluestar', aliases: ['Blue Star AC', 'Blue Star India'] },
      { name: 'Carrier', slug: 'carrier', aliases: ['Carrier Midea', 'Carrier India'] },
      { name: 'Hitachi', slug: 'hitachi', aliases: ['Johnson Controls Hitachi', 'Hitachi India'] },
      { name: 'Godrej', slug: 'godrej', aliases: ['Godrej Appliances'] },
      { name: 'Havells', slug: 'havells', aliases: ['Havells India', 'Lloyd'] },
      { name: 'Bajaj', slug: 'bajaj', aliases: ['Bajaj Electricals'] },
      { name: 'Crompton', slug: 'crompton', aliases: ['Crompton Greaves'] },
      { name: 'Racold', slug: 'racold', aliases: ['Ariston Racold'] },
      { name: 'AO Smith', slug: 'aosmith', aliases: ['A.O. Smith'] },
      { name: 'Kent', slug: 'kent', aliases: ['Kent RO', 'Kent RO Systems'] },
      { name: 'Aquaguard', slug: 'aquaguard', aliases: ['Eureka Forbes', 'Aquaguard RO'] },
      { name: 'Pureit', slug: 'pureit', aliases: ['HUL Pureit', 'Unilever Pureit'] },
      { name: 'Other', slug: 'other', aliases: ['Generic', 'Local', 'Unbranded'] },
    ];

    for (const b of standardBrands) {
      await this.prisma.brand.upsert({
        where: { normalizedSlug: b.slug },
        update: {},
        create: {
          name: b.name,
          normalizedSlug: b.slug,
          aliases: b.aliases,
        },
      });
    }

    this.logger.log('Standard brands seeded successfully.');
  }

  /**
   * Validate that at most one item in a collection has isPrimary=true.
   * If none has isPrimary=true, set the first element as primary.
   */
  private normalizePrimaryFlag<T extends { isPrimary?: boolean }>(items: T[], entityName: string): T[] {
    const primaryCount = items.filter((i) => i.isPrimary).length;
    if (primaryCount > 1) {
      throw new BadRequestException(`At most one ${entityName} can be designated as primary.`);
    }

    return items.map((item, index) => ({
      ...item,
      isPrimary: primaryCount === 1 ? !!item.isPrimary : index === 0,
    }));
  }

  /**
   * Record or update a multi-dimensional service diagnostic.
   * Enforces technician authorization (anti-IDOR), asset linkage, and immutable revision creation.
   */
  async recordOrUpdateDiagnostic(
    userId: string,
    userRole: UserRole,
    bookingId: string,
    dto: CreateOrUpdateDiagnosticDto,
  ) {
    let techProfileId = 'SYSTEM_ADMIN';

    // 1. Strict Authorization & BOLA Prevention
    if (userRole !== UserRole.TECHNICIAN && userRole !== UserRole.ADMIN && userRole !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Forbidden: Only technicians and administrators can record diagnostics.');
    }

    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        items: true,
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }

    if (userRole === UserRole.TECHNICIAN) {
      const techProfile = await this.prisma.technicianProfile.findUnique({
        where: { userId },
      });

      if (!techProfile) {
        throw new ForbiddenException('Only verified technicians can record diagnostics.');
      }

      if (!booking.technicianId || booking.technicianId !== techProfile.id) {
        throw new ForbiddenException('Forbidden: You are not the assigned technician for this booking.');
      }

      techProfileId = techProfile.id;
    }

    // 2. Lifecycle & BookingItem Ownership Validation
    // Note: Completed bookings accept late offline diagnostic sync packets, but do NOT bypass
    // authorization, bookingItem boundary validation, or concurrency/stale-write protection (baseRevision).
    if (booking.status === BookingStatus.CANCELLED) {
      throw new BadRequestException('Cannot record diagnostics for a cancelled booking.');
    }

    // Phase E: Prevent late/offline diagnostic submissions from silently changing a finalised invoice
    if (booking.isFinalized || booking.invoiceGeneratedAt != null) {
      if (
        (dto.diagnosticFee && dto.diagnosticFee > 0) ||
        (dto.laborCost && dto.laborCost > 0) ||
        (dto.partsCost && dto.partsCost > 0) ||
        (dto.totalCustomerCharge && dto.totalCustomerCharge > 0)
      ) {
        throw new ConflictException(
          'Booking invoice has already been finalized. Late or offline diagnostic submissions cannot alter financial charges of a finalized invoice.',
        );
      }
    }

    if (dto.bookingItemId) {
      const validItem = booking.items.find((i) => i.id === dto.bookingItemId);
      if (!validItem) {
        throw new BadRequestException(`BookingItem ${dto.bookingItemId} does not belong to booking ${bookingId}`);
      }
      if (validItem.status === BookingItemStatus.CANCELLED) {
        throw new BadRequestException(`Cannot record diagnostics for a cancelled booking item (${dto.bookingItemId}).`);
      }
    }

    // 3. Mode, Certainty & Research Eligibility Derivation
    const mode = dto.mode || DiagnosticSubmissionMode.CONFIRM;
    const certainty = dto.certainty || DiagnosisCertainty.CONFIRMED_OBSERVED;

    let dataQualityStatus: DataQualityStatus;
    let researchEligible: boolean;

    if (mode === DiagnosticSubmissionMode.DRAFT) {
      dataQualityStatus = DataQualityStatus.INCOMPLETE;
      researchEligible = false;
    } else {
      // mode === CONFIRM
      if (!dto.symptoms?.length) {
        throw new BadRequestException('Validation failed: CONFIRM mode requires at least one primary symptom.');
      }
      if (!dto.faults?.length) {
        throw new BadRequestException('Validation failed: CONFIRM mode requires at least one faulted component.');
      }
      if (!dto.resolutions?.length) {
        throw new BadRequestException('Validation failed: CONFIRM mode requires at least one resolution.');
      }

      if (certainty === DiagnosisCertainty.CONFIRMED_MEASURED) {
        // Enforce evidence requirement: CONFIRMED_MEASURED MUST be earned by at least one valid instrument measurement
        const hasValidMeasurement = dto.evidences?.some(
          (e) =>
            e.evidenceType === EvidenceType.INSTRUMENT_MEASUREMENT &&
            e.measurementValue !== undefined &&
            e.measurementValue !== null &&
            !isNaN(Number(e.measurementValue)) &&
            Boolean(e.measurementUnit?.trim()),
        );

        if (!hasValidMeasurement) {
          throw new BadRequestException(
            'Diagnostic validity violation: CONFIRMED_MEASURED certainty requires at least one instrument measurement with a recorded value and unit (e.g. pressure PSI, TDS ppm, temp °C).',
          );
        }

        dataQualityStatus = DataQualityStatus.COMPLETE;
        researchEligible = true;
      } else if (certainty === DiagnosisCertainty.CONFIRMED_OBSERVED) {
        // Enforce evidence requirement: CONFIRMED_OBSERVED MUST be earned by physical observation findings or inspection evidence
        const hasObservation =
          (dto.findings && dto.findings.length > 0) ||
          (dto.evidences && dto.evidences.length > 0);

        if (!hasObservation) {
          throw new BadRequestException(
            'Diagnostic validity violation: CONFIRMED_OBSERVED certainty requires recorded physical observation findings or inspection evidence.',
          );
        }

        dataQualityStatus = DataQualityStatus.COMPLETE;
        researchEligible = true;
      } else {
        // PRELIMINARY_SUSPECTED
        dataQualityStatus = DataQualityStatus.PENDING_VERIFICATION;
        researchEligible = false;
      }
    }

    // Domain Taxonomy Normalization & Compatibility Validation (only for provided codes)
    const symptomCodes = dto.symptoms?.map((s) => s.symptomCode) || [];
    const findingCodes = dto.findings?.map((f) => f.findingCode) || [];
    const faultCodes = dto.faults?.map((f) => f.faultedComponent) || [];

    if (symptomCodes.length || findingCodes.length || faultCodes.length) {
      const taxonomyCheck = validateTaxonomyCompatibility(
        dto.applianceCategory,
        symptomCodes,
        findingCodes,
        faultCodes,
      );

      if (!taxonomyCheck.isValid) {
        throw new BadRequestException(taxonomyCheck.errorReason);
      }
    }

    const normalizedSymptoms = dto.symptoms?.length ? this.normalizePrimaryFlag(dto.symptoms, 'symptom') : [];
    const normalizedFaults = dto.faults?.length ? this.normalizePrimaryFlag(dto.faults, 'fault') : [];
    const normalizedResolutions = dto.resolutions?.length ? this.normalizePrimaryFlag(dto.resolutions, 'resolution') : [];

    // 4. Resolve Brand (defaulting to 'Other' if omitted)
    const brandId = await this.resolveBrand(dto.brand || 'Other');

    // 5. Longitudinal Asset Linkage: Resolve or create ApplianceAsset for this specific item
    let assetId: string | null = null;
    const existingAsset = await this.prisma.applianceAsset.findFirst({
      where: {
        customerId: booking.customerId,
        category: dto.applianceCategory,
        brandId: brandId,
        ...(dto.modelNumber ? { modelNumber: dto.modelNumber } : {}),
      },
    });

    if (existingAsset) {
      assetId = existingAsset.id;
    } else {
      const serialHash = dto.modelNumber
        ? this.hashSerialNumber(`${dto.brand}-${dto.modelNumber}`)
        : null;

      const newAsset = await this.prisma.applianceAsset.create({
        data: {
          customerId: booking.customerId,
          category: dto.applianceCategory,
          brandId: brandId,
          modelNumber: dto.modelNumber,
          serialNumberHash: serialHash,
          serialHashVersion: 1,
          manufactureYear: dto.manufactureYear,
          purchaseDate: dto.purchaseDate ? new Date(dto.purchaseDate) : null,
          ageSource: dto.ageSource || AgeSource.UNKNOWN,
        },
      });
      assetId = newAsset.id;
    }

    // Link asset to booking if booking header has none assigned
    if (!booking.applianceAssetId) {
      await this.prisma.booking.update({
        where: { id: bookingId },
        data: { applianceAssetId: assetId },
      });
    }

    // 6. Compute Financials
    const diagnosticFee = dto.diagnosticFee ?? 0;
    const laborCost = dto.laborCost ?? 0;
    const partsCost = dto.partsCost ?? 0;
    const totalCharge = dto.totalCustomerCharge ?? (diagnosticFee + laborCost + partsCost);

    // 7. Atomic Persistence with Revisions & Targeted Concurrency Retry
    let attempts = 0;
    const maxAttempts = 5;
    let currentDiagId: string | null = null;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        return await this.prisma.$transaction(async (tx) => {
          // Find existing diagnostic by bookingItemId or bookingId
          const existingDiag = dto.bookingItemId
            ? await tx.serviceDiagnostic.findUnique({
                where: { bookingItemId: dto.bookingItemId },
                include: {
                  symptoms: true,
                  findings: true,
                  evidences: true,
                  faults: true,
                  resolutions: true,
                  revisions: { orderBy: { revisionNumber: 'desc' }, take: 1 },
                },
              })
            : await tx.serviceDiagnostic.findFirst({
                where: { bookingId, bookingItemId: null },
                include: {
                  symptoms: true,
                  findings: true,
                  evidences: true,
                  faults: true,
                  resolutions: true,
                  revisions: { orderBy: { revisionNumber: 'desc' }, take: 1 },
                },
              });

          let diagnosticRecord;

          if (existingDiag) {
            currentDiagId = existingDiag.id;
            // Stale draft protection: an incoming DRAFT should NEVER overwrite or downgrade an already confirmed diagnostic
            if (
              mode === DiagnosticSubmissionMode.DRAFT &&
              (existingDiag.confirmedAt !== null ||
                existingDiag.dataQualityStatus === DataQualityStatus.COMPLETE ||
                existingDiag.dataQualityStatus === DataQualityStatus.PENDING_VERIFICATION)
            ) {
              this.logger.warn(`Stale draft rejected: Diagnostic ${existingDiag.id} is already confirmed.`);
              return existingDiag;
            }

            // Invariant: Every existing diagnostic MUST have at least one revision (atomic creation invariant)
            if (!existingDiag.revisions || existingDiag.revisions.length === 0) {
              throw new InternalServerErrorException(
                `Diagnostic data integrity violation: Diagnostic ${existingDiag.id} exists but contains zero revisions. Every diagnostic must have an initial revision created atomically upon creation.`,
              );
            }

            // Idempotency: compare sequence within the same client instance stream or duplicate submission UUID
            // CRITICAL: This MUST be evaluated BEFORE the optimistic concurrency (baseRevision) check.
            // If the client's original request was committed (revision N -> N+1) but the HTTP response was lost,
            // the client's outbox will retry with the exact same submissionId and its original baseRevision (N).
            // Evaluating idempotency first allows the server to recognize the duplicate and return HTTP 200 (N+1)
            // instead of falsely rejecting the retry as a stale revision (409).
            const latestRev = existingDiag.revisions[0];
            const snapshot = latestRev?.snapshotData as any;
            const existingInstanceId = snapshot?.clientInstanceId;
            const existingSeq = snapshot?.clientSequence;

            // Same submission UUID: exact duplicate retry
            if (
              dto.clientSubmissionId &&
              (snapshot?.clientSubmissionId === dto.clientSubmissionId ||
                existingDiag.revisions.some((r) => (r.snapshotData as any)?.clientSubmissionId === dto.clientSubmissionId))
            ) {
              this.logger.log(`Ignoring duplicate submission with clientSubmissionId ${dto.clientSubmissionId}`);
              return existingDiag;
            }

            // Same instance stream: sequence must strictly increase (superseded or duplicate retry)
            if (
              dto.clientInstanceId &&
              existingInstanceId &&
              dto.clientInstanceId === existingInstanceId &&
              dto.clientSequence !== undefined &&
              existingSeq !== undefined &&
              existingSeq >= dto.clientSequence
            ) {
              this.logger.log(
                `Ignoring superseded clientSequence ${dto.clientSequence} <= existing ${existingSeq} for instance ${dto.clientInstanceId}`,
              );
              return existingDiag;
            }

            // Optimistic Concurrency Invariant: updating an existing diagnostic strictly REQUIRES baseRevision to match currentServerRevision
            const currentRevisionNumber = existingDiag.revisions[0].revisionNumber;
            if (dto.baseRevision === undefined) {
              throw new ConflictException(
                `Diagnostic revision conflict: baseRevision is required when updating an existing diagnostic (current server revision is ${currentRevisionNumber}). Please provide baseRevision to prevent concurrent overwrite.`,
              );
            }

            if (dto.baseRevision < currentRevisionNumber) {
              throw new ConflictException(
                `Diagnostic revision conflict: update is based on stale revision ${dto.baseRevision}, but server is at revision ${currentRevisionNumber}. Please refresh and reconcile.`,
              );
            }
            if (dto.baseRevision > currentRevisionNumber) {
              throw new ConflictException(
                `Diagnostic revision conflict: update specifies future baseRevision ${dto.baseRevision}, but server is only at revision ${currentRevisionNumber}. Please refresh and reconcile.`,
              );
            }

            // Material change check: only increment revision on material modifications
            const isMaterialChange =
              existingDiag.dataQualityStatus === DataQualityStatus.COMPLETE ||
              mode === DiagnosticSubmissionMode.CONFIRM ||
              existingDiag.symptoms[0]?.symptomCode !== normalizedSymptoms[0]?.symptomCode ||
              existingDiag.faults[0]?.faultedComponent !== normalizedFaults[0]?.faultedComponent;

            if (isMaterialChange) {
              const lastRevNum = existingDiag.revisions[0]?.revisionNumber ?? 1;
              const nextRevNum = lastRevNum + 1;

              // Pure diagnostic and technical snapshot — zero PII / operational identifiers
              const snapshotData = {
                taxonomyVersion: existingDiag.taxonomyVersion,
                applianceCategory: existingDiag.applianceCategory,
                certainty: existingDiag.certainty,
                diagnosticCostSnapshot: {
                  diagnosticFee: Number(existingDiag.diagnosticFee),
                  laborCost: Number(existingDiag.laborCost),
                  partsCost: Number(existingDiag.partsCost),
                  totalCustomerCharge: Number(existingDiag.totalCustomerCharge),
                },
                waterTdsPpm: existingDiag.waterTdsPpm,
                dataQualityStatus: existingDiag.dataQualityStatus,
                researchEligible: existingDiag.researchEligible,
                clientInstanceId: dto.clientInstanceId,
                clientSubmissionId: dto.clientSubmissionId,
                clientSequence: dto.clientSequence,
                baseRevision: dto.baseRevision,
                symptoms: existingDiag.symptoms.map((s) => ({
                  symptomCode: s.symptomCode,
                  isPrimary: s.isPrimary,
                })),
                findings: existingDiag.findings.map((f) => ({
                  findingCode: f.findingCode,
                  observation: f.observation,
                  isAbnormal: f.isAbnormal,
                })),
                evidences: existingDiag.evidences.map((e) => ({
                  evidenceType: e.evidenceType,
                  description: e.description,
                  measurementValue: e.measurementValue,
                  measurementUnit: e.measurementUnit,
                  referenceMin: e.referenceMin,
                  referenceMax: e.referenceMax,
                  isAbnormal: e.isAbnormal,
                })),
                faults: existingDiag.faults.map((f) => ({
                  faultedComponent: f.faultedComponent,
                  rootCauseCategory: f.rootCauseCategory,
                  severity: f.severity,
                  isPrimary: f.isPrimary,
                })),
                resolutions: existingDiag.resolutions.map((r) => ({
                  resolutionType: r.resolutionType,
                  isPrimary: r.isPrimary,
                  description: r.description,
                  sparePartId: r.sparePartId,
                  cost: Number(r.cost),
                })),
              };

              await tx.serviceDiagnosticRevision.create({
                data: {
                  diagnosticId: existingDiag.id,
                  revisionNumber: nextRevNum,
                  modifiedByTechId: techProfileId,
                  changeReason: dto.changeReason || (mode === DiagnosticSubmissionMode.DRAFT ? 'Diagnostic draft amended' : 'Diagnostic confirmed'),
                  snapshotData: snapshotData as any,
                },
              });
            }

            // Delete old normalized children
            await tx.diagnosticSymptom.deleteMany({ where: { diagnosticId: existingDiag.id } });
            await tx.diagnosticFinding.deleteMany({ where: { diagnosticId: existingDiag.id } });
            await tx.diagnosticEvidence.deleteMany({ where: { diagnosticId: existingDiag.id } });
            await tx.diagnosticFault.deleteMany({ where: { diagnosticId: existingDiag.id } });
            await tx.diagnosticResolution.deleteMany({ where: { diagnosticId: existingDiag.id } });

            // Update header
            diagnosticRecord = await tx.serviceDiagnostic.update({
              where: { id: existingDiag.id },
              data: {
                applianceAssetId: assetId,
                brandId,
                bookingItemId: dto.bookingItemId,
                applianceCategory: dto.applianceCategory,
                manufactureYear: dto.manufactureYear,
                purchaseDate: dto.purchaseDate ? new Date(dto.purchaseDate) : null,
                ageSource: dto.ageSource || AgeSource.UNKNOWN,
                certainty,
                diagnosticFee,
                laborCost,
                partsCost,
                totalCustomerCharge: totalCharge,
                technicianNotes: dto.technicianNotes,
                waterTdsPpm: dto.waterTdsPpm,
                city: booking.snapshotCity || 'Ahmedabad',
                postalCode: booking.snapshotPostalCode || '380001',
                locality: booking.snapshotLandmark,
                dataQualityStatus,
                researchEligible,
                confirmedAt: mode === DiagnosticSubmissionMode.CONFIRM ? new Date() : null,

                symptoms: normalizedSymptoms.length
                  ? {
                      create: normalizedSymptoms.map((s) => ({
                        symptomCode: s.symptomCode,
                        isPrimary: s.isPrimary,
                      })),
                    }
                  : undefined,
                findings: dto.findings?.length
                  ? {
                      create: dto.findings.map((f) => ({
                        findingCode: f.findingCode,
                        observation: f.observation,
                        isAbnormal: f.isAbnormal ?? true,
                      })),
                    }
                  : undefined,
                evidences: dto.evidences?.length
                  ? {
                      create: dto.evidences.map((e) => ({
                        evidenceType: e.evidenceType,
                        description: e.description,
                        measurementValue: e.measurementValue,
                        measurementUnit: e.measurementUnit,
                        referenceMin: e.referenceMin,
                        referenceMax: e.referenceMax,
                        isAbnormal: e.isAbnormal ?? true,
                      })),
                    }
                  : undefined,
                faults: normalizedFaults.length
                  ? {
                      create: normalizedFaults.map((f) => ({
                        faultedComponent: f.faultedComponent,
                        rootCauseCategory: f.rootCauseCategory,
                        severity: f.severity,
                        isPrimary: f.isPrimary,
                      })),
                    }
                  : undefined,
                resolutions: normalizedResolutions.length
                  ? {
                      create: normalizedResolutions.map((r) => ({
                        resolutionType: r.resolutionType,
                        isPrimary: r.isPrimary,
                        description: r.description,
                        sparePartId: r.sparePartId,
                        cost: r.cost ?? 0,
                      })),
                    }
                  : undefined,
              },
              include: {
                symptoms: true,
                findings: true,
                evidences: true,
                faults: true,
                resolutions: true,
                revisions: { orderBy: { revisionNumber: 'desc' } },
                brand: true,
              },
            });
          } else {
            // Brand new diagnostic creation: if client passed baseRevision > 0, reject as future revision
            if (dto.baseRevision !== undefined && dto.baseRevision > 0) {
              throw new ConflictException(
                `Diagnostic revision conflict: update specifies future baseRevision ${dto.baseRevision}, but no diagnostic record exists yet on the server.`,
              );
            }

            // Create brand new diagnostic
            diagnosticRecord = await tx.serviceDiagnostic.create({
              data: {
                bookingId,
                bookingItemId: dto.bookingItemId,
                applianceAssetId: assetId,
                brandId,
                applianceCategory: dto.applianceCategory,
                recordedByTechId: techProfileId,
                manufactureYear: dto.manufactureYear,
                purchaseDate: dto.purchaseDate ? new Date(dto.purchaseDate) : null,
                ageSource: dto.ageSource || AgeSource.UNKNOWN,
                certainty,
                diagnosticFee,
                laborCost,
                partsCost,
                totalCustomerCharge: totalCharge,
                technicianNotes: dto.technicianNotes,
                waterTdsPpm: dto.waterTdsPpm,
                city: booking.snapshotCity || 'Ahmedabad',
                postalCode: booking.snapshotPostalCode || '380001',
                locality: booking.snapshotLandmark,
                dataQualityStatus,
                researchEligible,
                confirmedAt: mode === DiagnosticSubmissionMode.CONFIRM ? new Date() : null,

                symptoms: normalizedSymptoms.length
                  ? {
                      create: normalizedSymptoms.map((s) => ({
                        symptomCode: s.symptomCode,
                        isPrimary: s.isPrimary,
                      })),
                    }
                  : undefined,
                findings: dto.findings?.length
                  ? {
                      create: dto.findings.map((f) => ({
                        findingCode: f.findingCode,
                        observation: f.observation,
                        isAbnormal: f.isAbnormal ?? true,
                      })),
                    }
                  : undefined,
                evidences: dto.evidences?.length
                  ? {
                      create: dto.evidences.map((e) => ({
                        evidenceType: e.evidenceType,
                        description: e.description,
                        measurementValue: e.measurementValue,
                        measurementUnit: e.measurementUnit,
                        referenceMin: e.referenceMin,
                        referenceMax: e.referenceMax,
                        isAbnormal: e.isAbnormal ?? true,
                      })),
                    }
                  : undefined,
                faults: normalizedFaults.length
                  ? {
                      create: normalizedFaults.map((f) => ({
                        faultedComponent: f.faultedComponent,
                        rootCauseCategory: f.rootCauseCategory,
                        severity: f.severity,
                        isPrimary: f.isPrimary,
                      })),
                    }
                  : undefined,
                resolutions: normalizedResolutions.length
                  ? {
                      create: normalizedResolutions.map((r) => ({
                        resolutionType: r.resolutionType,
                        isPrimary: r.isPrimary,
                        description: r.description,
                        sparePartId: r.sparePartId,
                        cost: r.cost ?? 0,
                      })),
                    }
                  : undefined,

                revisions: {
                  create: {
                    revisionNumber: 1,
                    modifiedByTechId: techProfileId,
                    changeReason: mode === DiagnosticSubmissionMode.DRAFT
                      ? 'Initial diagnostic draft saved on site'
                      : 'Initial diagnostic confirmed on site',
                    snapshotData: {
                      taxonomyVersion: TAXONOMY_VERSION,
                      applianceCategory: dto.applianceCategory,
                      certainty,
                      diagnosticCostSnapshot: {
                        diagnosticFee,
                        laborCost,
                        partsCost,
                        totalCustomerCharge: totalCharge,
                      },
                      dataQualityStatus,
                      researchEligible,
                      clientInstanceId: dto.clientInstanceId,
                      clientSubmissionId: dto.clientSubmissionId,
                      clientSequence: dto.clientSequence,
                      baseRevision: dto.baseRevision,
                    },
                  },
                },
              },
              include: {
                symptoms: true,
                findings: true,
                evidences: true,
                faults: true,
                resolutions: true,
                revisions: { orderBy: { revisionNumber: 'desc' } },
                brand: true,
              },
            });
          }

          const currentRevision = diagnosticRecord.revisions?.length
            ? Math.max(...diagnosticRecord.revisions.map((r: any) => r.revisionNumber))
            : 1;

          return {
            ...diagnosticRecord,
            currentRevision,
          };
        });
      } catch (err: any) {
        // Handle P2002 unique constraint (revision collision or unique booking collision) or P2034 (transaction write conflict)
        const isP2002 = err.code === 'P2002';
        const isP2034 = err.code === 'P2034';
        const target = err.meta?.target;
        const targetList = Array.isArray(target) ? target : [String(target || '')];
        const targetStr = targetList.join(',');

        // Specifically verify the collision is on ServiceDiagnosticRevision(diagnosticId, revisionNumber)
        const hasDiagnosticId = targetList.some((t: string) => t.includes('diagnosticId') || t.includes('diagnostic_id'));
        const hasRevisionNumber = targetList.some((t: string) => t.includes('revisionNumber') || t.includes('revision_number'));
        const isRevisionUniqueConstraint =
          (hasDiagnosticId && hasRevisionNumber) ||
          targetStr.includes('diagnosticId_revisionNumber') ||
          targetStr.includes('diagnostic_id_revision_number') ||
          targetStr.includes('service_diagnostic_revisions_diagnosticId_revisionNumber') ||
          targetStr.includes('service_diagnostic_revisions_diagnostic_id_revision_number_key');

        const isRevisionCollision = isP2002 && isRevisionUniqueConstraint;

        // If a revision number collision occurred during concurrent execution with baseRevision,
        // the rolled-back transaction proved that a concurrent write committed a newer revision.
        // Query latest committed revision safely OUTSIDE the failed transaction.
        if (isRevisionCollision && dto.baseRevision !== undefined) {
          let latestRevNumber = dto.baseRevision + 1;
          if (currentDiagId) {
            try {
              const latest = await this.prisma.serviceDiagnosticRevision.findFirst({
                where: { diagnosticId: currentDiagId },
                orderBy: { revisionNumber: 'desc' },
              });
              if (latest) {
                latestRevNumber = latest.revisionNumber;
              }
            } catch {
              // Non-blocking fallback: if outside query encounters an issue, latestRevNumber is at least dto.baseRevision + 1
            }
          }
          throw new ConflictException(
            `Diagnostic revision conflict: concurrent update committed revision ${latestRevNumber}, while your update is based on revision ${dto.baseRevision}. Please refresh and reconcile.`,
          );
        }

        const isWriteConflict = isP2034 || (err.message && err.message.toLowerCase().includes('write conflict'));

        if ((isRevisionCollision || isWriteConflict) && attempts < maxAttempts) {
          const delayMs = 60 * attempts + Math.floor(Math.random() * 60);
          this.logger.warn(
            `Targeted concurrency collision (${err.code}: ${targetStr || err.message}). Retrying attempt ${attempts}/${maxAttempts} in ${delayMs}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        throw err;
      }
    }
    throw new BadRequestException('Diagnostic update failed after maximum concurrency retries.');
  }

  /**
   * Fetch full diagnostic details for a booking with BOLA/IDOR protection.
   */
  async getDiagnosticByBookingId(
    userId: string,
    userRole: UserRole,
    bookingId: string,
    bookingItemId?: string,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }

    if (userRole === UserRole.TECHNICIAN) {
      const techProfile = await this.prisma.technicianProfile.findUnique({
        where: { userId },
      });

      if (!techProfile || booking.technicianId !== techProfile.id) {
        throw new ForbiddenException('Forbidden: You are not authorized to view this diagnostic.');
      }
    }

    const whereClause: any = { bookingId };
    if (bookingItemId) {
      const item = await this.prisma.bookingItem.findUnique({
        where: { id: bookingItemId },
      });
      if (!item || item.bookingId !== bookingId) {
        throw new NotFoundException(`BookingItem ${bookingItemId} does not belong to booking ${bookingId}`);
      }
      whereClause.bookingItemId = bookingItemId;
    }

    const record = await this.prisma.serviceDiagnostic.findFirst({
      where: whereClause,
      include: {
        brand: true,
        applianceAsset: true,
        symptoms: true,
        findings: true,
        evidences: true,
        faults: true,
        resolutions: true,
        revisions: {
          orderBy: { revisionNumber: 'desc' },
        },
      },
    });

    if (!record) {
      return null;
    }

    const currentRevision = record.revisions?.length
      ? Math.max(...record.revisions.map((r: any) => r.revisionNumber))
      : 1;

    return {
      ...record,
      currentRevision,
    };
  }

  /**
   * Fixed-contract public intelligence summary with N >= 20 suppression policy.
   * Safe for public research hubs, media reports, and consumer calculators.
   */
  async getPublicIntelligenceSummary(category: ApplianceCategory) {
    const totalCount = await this.prisma.serviceDiagnostic.count({
      where: {
        applianceCategory: category,
        dataQualityStatus: DataQualityStatus.COMPLETE,
        researchEligible: true,
      },
    });

    // Enforce Minimum Sample Threshold for statistical integrity and re-identification prevention
    if (totalCount < this.MIN_PUBLIC_COHORT_SIZE) {
      return {
        status: 'INSUFFICIENT_DATA',
        category,
        sampleSize: totalCount,
        minimumRequired: this.MIN_PUBLIC_COHORT_SIZE,
        message: `A minimum of ${this.MIN_PUBLIC_COHORT_SIZE} verified field cases are required before public research metrics can be published.`,
      };
    }

    // 1. Root Cause Breakdown
    const faults = await this.prisma.diagnosticFault.findMany({
      where: {
        diagnostic: {
          applianceCategory: category,
          dataQualityStatus: DataQualityStatus.COMPLETE,
          researchEligible: true,
        },
      },
      select: {
        rootCauseCategory: true,
        faultedComponent: true,
      },
    });

    const rootCauseCounts: Record<string, number> = {};
    const componentCounts: Record<string, number> = {};

    for (const f of faults) {
      rootCauseCounts[f.rootCauseCategory] = (rootCauseCounts[f.rootCauseCategory] || 0) + 1;
      componentCounts[f.faultedComponent] = (componentCounts[f.faultedComponent] || 0) + 1;
    }

    const rootCauseDistribution = Object.entries(rootCauseCounts).map(([cause, count]) => ({
      rootCause: cause,
      count,
      percentage: Number(((count / faults.length) * 100).toFixed(1)),
    })).sort((a, b) => b.count - a.count);

    const topComponents = Object.entries(componentCounts).map(([component, count]) => ({
      component,
      count,
      percentage: Number(((count / faults.length) * 100).toFixed(1)),
    })).sort((a, b) => b.count - a.count).slice(0, 8);

    // 2. Brand Breakdown (Suppressing brands with N < 20 into 'OTHER')
    const diagnosticsWithBrand = await this.prisma.serviceDiagnostic.findMany({
      where: {
        applianceCategory: category,
        dataQualityStatus: DataQualityStatus.COMPLETE,
        researchEligible: true,
      },
      select: {
        brand: { select: { name: true } },
      },
    });

    const rawBrandCounts: Record<string, number> = {};
    for (const d of diagnosticsWithBrand) {
      const bName = d.brand?.name || 'Other';
      rawBrandCounts[bName] = (rawBrandCounts[bName] || 0) + 1;
    }

    let suppressedOtherCount = 0;
    const brandBreakdown: { brand: string; count: number; percentage: number }[] = [];

    for (const [brand, count] of Object.entries(rawBrandCounts)) {
      if (count >= this.MIN_PUBLIC_COHORT_SIZE) {
        brandBreakdown.push({
          brand,
          count,
          percentage: Number(((count / totalCount) * 100).toFixed(1)),
        });
      } else {
        suppressedOtherCount += count;
      }
    }

    if (suppressedOtherCount > 0) {
      brandBreakdown.push({
        brand: 'Other / Low-Volume Brands (Aggregated)',
        count: suppressedOtherCount,
        percentage: Number(((suppressedOtherCount / totalCount) * 100).toFixed(1)),
      });
    }

    brandBreakdown.sort((a, b) => b.count - a.count);

    // 3. Median Financial Metrics (Decomposed)
    const financialRecords = await this.prisma.serviceDiagnostic.findMany({
      where: {
        applianceCategory: category,
        dataQualityStatus: DataQualityStatus.COMPLETE,
        researchEligible: true,
      },
      select: {
        laborCost: true,
        partsCost: true,
        totalCustomerCharge: true,
      },
    });

    const extractMedian = (values: number[]) => {
      if (!values.length) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };

    const laborCosts = financialRecords.map((r) => Number(r.laborCost));
    const partsCosts = financialRecords.map((r) => Number(r.partsCost));
    const totalCharges = financialRecords.map((r) => Number(r.totalCustomerCharge));

    return {
      status: 'PUBLISHED',
      category,
      sampleSize: totalCount,
      taxonomyVersion: TAXONOMY_VERSION,
      updatedAt: new Date(),
      provenance: {
        dataSource: 'Mubryx Verified First-Party Doorstep Service Records',
        geographicScope: 'Ahmedabad Urban Agglomeration',
        exclusionCriteria: 'Routine unverified inquiries and cancelled jobs excluded',
        privacyPolicy: 'Cohorts with N < 20 aggregated to prevent re-identification',
      },
      metrics: {
        medianLaborCost: extractMedian(laborCosts),
        medianPartsCost: extractMedian(partsCosts),
        medianTotalCharge: extractMedian(totalCharges),
      },
      topRootCauses: rootCauseDistribution,
      topFaultedComponents: topComponents,
      brandRepresentation: brandBreakdown,
    };
  }

  /**
   * Returns canonical brands, optionally filtered by search query.
   */
  async getCanonicalBrands(query?: string) {
    const where: any = { isActive: true };
    if (query?.trim()) {
      const q = query.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { normalizedSlug: { contains: q.toLowerCase() } },
        { aliases: { has: q } },
      ];
    }
    return this.prisma.brand.findMany({
      where,
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        normalizedSlug: true,
        aliases: true,
      },
    });
  }

  /**
   * Returns category taxonomy catalog with metadata-driven measurement definitions.
   */
  getTaxonomyForCategory(category: ApplianceCategory) {
    return getTaxonomyForCategory(category);
  }
}
