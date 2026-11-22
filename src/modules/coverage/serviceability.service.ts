import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CoverageService } from './coverage.service';
import {
  CoverageChannel,
  ServiceabilityStatus,
  CoverageResolutionProvenance,
  ServiceabilityCheckInput,
  ServiceabilityCheckResult,
} from './coverage.types';

@Injectable()
export class ServiceabilityService {
  private readonly logger = new Logger(ServiceabilityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly coverageService: CoverageService,
  ) {}

  /**
   * Authoritative serviceability check endpoint.
   * Resolves PIN from point, place, address, or preview and checks against
   * the active published coverage policy for the specified business channel.
   */
  async checkServiceability(
    input: ServiceabilityCheckInput,
  ): Promise<ServiceabilityCheckResult> {
    const channel = input.channel || CoverageChannel.RETAIL;
    const activePolicy = await this.coverageService.getActivePolicy(channel);

    if (!activePolicy) {
      return {
        status: ServiceabilityStatus.UNAVAILABLE,
        channel,
        policyVersion: 0,
        revisionId: '',
        resolutionProvenance: CoverageResolutionProvenance.FALLBACK_PIN_STRING,
        schedulingAvailable: false,
        reasons: ['NO_ACTIVE_POLICY'],
        userMessage: 'Service is temporarily undergoing maintenance in this region.',
      };
    }

    let resolvedPin: string | null = null;
    let provenance: CoverageResolutionProvenance =
      CoverageResolutionProvenance.FALLBACK_PIN_STRING;
    let cityRecord: any = null;
    let locality: string | undefined = input.locality;

    switch (input.type) {
      case 'PIN_PREVIEW': {
        resolvedPin = this.coverageService.normalizePin(input.postalCode);
        provenance = CoverageResolutionProvenance.POSTAL_EXACT;
        break;
      }

      case 'OWNED_ADDRESS': {
        if (!input.addressId) {
          return this.createNeedsConfirmationResult(channel, activePolicy, 'Address ID is required');
        }

        const address = await this.prisma.customerAddress.findUnique({
          where: { id: input.addressId },
        });

        if (!address) {
          throw new NotFoundException({
            message: 'Service address not found.',
            errorCode: 'ADDRESS_NOT_FOUND',
          });
        }

        if (input.customerId && address.customerId !== input.customerId) {
          throw new ForbiddenException({
            message: 'Access to address forbidden.',
            errorCode: 'FORBIDDEN_ADDRESS',
          });
        }

        resolvedPin = this.coverageService.normalizePin(
          address.verifiedPostalCode || address.postalCode,
        );

        if (!resolvedPin && address.completeAddress) {
          // Extract 6-digit PIN from full address string
          const pinMatch = address.completeAddress.match(/\b([1-9][0-9]{5})\b/);
          if (pinMatch) {
            resolvedPin = pinMatch[1];
          }
        }

        // Layer 3: Authoritative multi-signal postal resolution if postal code wasn't stored
        if (!resolvedPin) {
          const resolved = await this.coverageService.resolveAuthoritativePostalCode({
            completeAddress: address.completeAddress,
            postalCode: address.postalCode,
            latitude: address.latitude,
            longitude: address.longitude,
            city: address.city,
            state: address.state,
          });
          if (resolved?.postalCode) {
            resolvedPin = resolved.postalCode;
            provenance = CoverageResolutionProvenance.REVERSE_GEOCODE_CORROBORATED;
          }
        }

        locality = address.landmark || address.city || undefined;
        provenance = provenance || CoverageResolutionProvenance.POSTAL_EXACT;
        break;
      }

      case 'POINT': {
        // GPS Point verification
        if (input.latitude === undefined || input.longitude === undefined) {
          return this.createNeedsConfirmationResult(channel, activePolicy, 'Missing GPS coordinates');
        }

        // If client already provided a geocoded postal code alongside GPS, corroborate it
        if (input.postalCode) {
          const rawCandidate = this.coverageService.normalizePin(input.postalCode);
          if (rawCandidate) {
            resolvedPin = rawCandidate;
            provenance = CoverageResolutionProvenance.REVERSE_GEOCODE_CORROBORATED;
          }
        }

        // Corroborate with authoritative postal resolution if pin is still not resolved
        if (!resolvedPin) {
          const resolved = await this.coverageService.resolveAuthoritativePostalCode({
            postalCode: input.postalCode,
            latitude: input.latitude,
            longitude: input.longitude,
            city: input.city,
          });
          if (resolved?.postalCode) {
            resolvedPin = resolved.postalCode;
            provenance = CoverageResolutionProvenance.REVERSE_GEOCODE_CORROBORATED;
          }
        }
        break;
      }

      case 'PLACE': {
        if (input.postalCode) {
          resolvedPin = this.coverageService.normalizePin(input.postalCode);
          provenance = CoverageResolutionProvenance.POSTAL_EXACT;
        } else if (input.locality || input.city) {
          const results = await this.coverageService.searchDirectory(
            input.locality || input.city || '',
          );
          if (results.length > 0) {
            resolvedPin = results[0].postalCode;
            provenance = CoverageResolutionProvenance.REVERSE_GEOCODE_CORROBORATED;
          }
        }
        break;
      }
    }

    if (!resolvedPin) {
      return this.createNeedsConfirmationResult(
        channel,
        activePolicy,
        'Please enter or select a valid 6-digit postal PIN code.',
      );
    }

    // Evaluate coverage for resolved PIN
    const evaluation = await this.coverageService.evaluatePinCoverage(
      resolvedPin,
      channel,
    );

    // If address was checked, persist authoritative coverage snapshot on the address record
    if (input.type === 'OWNED_ADDRESS' && input.addressId) {
      try {
        await this.prisma.customerAddress.update({
          where: { id: input.addressId },
          data: {
            verifiedPostalCode: resolvedPin,
            verifiedCityId: evaluation.cityId || null,
            serviceabilityStatus: evaluation.status as any,
            resolutionProvenance: provenance as any,
            lastResolvedAt: new Date(),
            addressVersion: { increment: 1 },
          },
        });
      } catch (err: any) {
        this.logger.warn(`Failed to snapshot address coverage: ${err.message}`);
      }
    }

    if (evaluation.cityId) {
      cityRecord = await this.prisma.cityDirectory.findUnique({
        where: { id: evaluation.cityId },
      });
    }

    const postalRecord = await this.prisma.postalDirectory.findUnique({
      where: { country_postalCode: { country: 'IN', postalCode: resolvedPin } },
    });

    const isAvailable = evaluation.status === ServiceabilityStatus.AVAILABLE;

    const userMessage = isAvailable
      ? `Service is available in ${locality || cityRecord?.name || 'your area'} (PIN ${resolvedPin}).`
      : evaluation.reason === 'CITY_PAUSED'
        ? `Services in ${cityRecord?.name || 'this city'} are currently paused. We will resume shortly.`
        : evaluation.reason === 'PIN_PAUSED'
          ? `Services are currently paused in PIN ${resolvedPin}. We will resume shortly.`
          : `Mubryx is currently not available at PIN ${resolvedPin}. We are expanding quickly!`;

    return {
      status: evaluation.status,
      channel,
      policyVersion: evaluation.policyVersion,
      revisionId: evaluation.revisionId,
      postalCode: resolvedPin,
      locality,
      city: cityRecord
        ? {
            id: cityRecord.id,
            name: cityRecord.name,
            slug: cityRecord.slug,
            state: cityRecord.state,
            status: cityRecord.status as any,
          }
        : undefined,
      pinRule: postalRecord
        ? {
            status: (evaluation.pinStatus as any) || 'DISABLED',
            leadTimeHours: evaluation.leadTimeHours ?? 2,
            localityLabels: postalRecord.localityLabels,
            postalDistrict: postalRecord.postalDistrict || undefined,
          }
        : undefined,
      resolutionProvenance: provenance,
      schedulingAvailable: isAvailable,
      reasons: evaluation.reason ? [evaluation.reason] : [],
      userMessage,
    };
  }

  private createNeedsConfirmationResult(
    channel: CoverageChannel,
    activePolicy: any,
    reason: string,
  ): ServiceabilityCheckResult {
    return {
      status: ServiceabilityStatus.NEEDS_ADDRESS_CONFIRMATION,
      channel,
      policyVersion: activePolicy.policyVersion,
      revisionId: activePolicy.revisionId,
      resolutionProvenance: CoverageResolutionProvenance.FALLBACK_PIN_STRING,
      schedulingAvailable: false,
      reasons: [reason],
      userMessage: reason || 'Please select an exact address with a 6-digit PIN code.',
    };
  }

  /**
   * Fallback heuristic: find nearest postal record by Euclidean distance if coordinates provided
   * within ~10km bounding radius.
   */
  private async findNearestPostalInDirectory(lat: number, lng: number) {
    const latDelta = 0.1; // ~11 km
    const lngDelta = 0.1;

    const candidates = await this.prisma.postalDirectory.findMany({
      where: {
        latitude: { gte: lat - latDelta, lte: lat + latDelta },
        longitude: { gte: lng - lngDelta, lte: lng + lngDelta },
      },
      take: 5,
    });

    if (candidates.length === 0) return null;

    let closest = candidates[0];
    let minDistance = Infinity;

    for (const c of candidates) {
      if (c.latitude != null && c.longitude != null) {
        const d =
          Math.pow(c.latitude - lat, 2) + Math.pow(c.longitude - lng, 2);
        if (d < minDistance) {
          minDistance = d;
          closest = c;
        }
      }
    }
    return closest;
  }
}
