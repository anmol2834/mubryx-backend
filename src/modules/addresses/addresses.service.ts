import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateAddressDto, UpdateAddressDto } from './dto/address.dto';
import { CoverageService } from '../coverage/coverage.service';
import { ServiceabilityStatus, CoverageChannel, CoverageResolutionProvenance } from '../coverage/coverage.types';
import { calculateHaversineDistanceKm } from '../../common/utils/distance.util';

@Injectable()
export class AddressesService {
  private readonly logger = new Logger(AddressesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly coverageService: CoverageService,
  ) {}

  /**
   * Helper to attach authoritative live serviceability evaluation to an address.
   */
  private async augmentAddressWithCoverage(addr: any) {
    if (!addr) return addr;
    let postal =
      addr.verifiedPostalCode ||
      addr.postalCode ||
      addr.completeAddress?.match(/\b([1-9][0-9]{5})\b/)?.[1] ||
      null;

    let cityId: string | null = addr.verifiedCityId || null;
    let city = addr.city || null;
    let finalLat = addr.latitude ?? null;
    let finalLng = addr.longitude ?? null;

    // Automatic PIN code resolution if missing
    if (!postal || postal.length !== 6) {
      const resolved = await this.coverageService.resolveAuthoritativePostalCode({
        completeAddress: addr.completeAddress,
        postalCode: addr.postalCode,
        latitude: addr.latitude,
        longitude: addr.longitude,
        city: addr.city,
        state: addr.state,
      });

      if (resolved?.postalCode) {
        postal = resolved.postalCode;
        if (!city && resolved.city) city = resolved.city;
        if ((!finalLat || !finalLng) && resolved.latitude && resolved.longitude) {
          finalLat = resolved.latitude;
          finalLng = resolved.longitude;
        }

        // Asynchronously persist resolved postal code and coordinates back to DB
        this.prisma.customerAddress
          .update({
            where: { id: addr.id },
            data: {
              postalCode: postal,
              verifiedPostalCode: postal,
              city: city,
              latitude: finalLat,
              longitude: finalLng,
              resolutionProvenance: resolved.provenance,
              lastResolvedAt: new Date(),
            },
          })
          .catch((err) =>
            this.logger.warn(`Failed to cache resolved postal code for address ${addr.id}: ${err.message}`),
          );
      }
    }

    let isServiceable = false;
    let serviceabilityStatus = ServiceabilityStatus.UNAVAILABLE;
    let serviceabilityWarning: string | null = null;

    if (postal) {
      try {
        const evalResult = await this.coverageService.evaluatePinCoverage(
          postal,
          CoverageChannel.RETAIL,
        );
        isServiceable = evalResult.isServiceable;
        serviceabilityStatus = evalResult.status;
        cityId = evalResult.cityId || cityId;
        if (!isServiceable) {
          if (evalResult.reason === 'CITY_PAUSED') {
            serviceabilityWarning = 'Services in this city are currently paused.';
          } else if (evalResult.reason === 'PIN_PAUSED') {
            serviceabilityWarning = `Services are currently paused in PIN ${postal}.`;
          } else {
            serviceabilityWarning = `Mubryx is currently not available at PIN ${postal}. Services cannot be booked to this location yet.`;
          }
        }
      } catch {
        isServiceable = addr.serviceabilityStatus === ServiceabilityStatus.AVAILABLE;
        serviceabilityStatus =
          (addr.serviceabilityStatus as any) || ServiceabilityStatus.UNAVAILABLE;
      }
    } else {
      isServiceable = false;
      serviceabilityStatus = ServiceabilityStatus.UNAVAILABLE;
      serviceabilityWarning = 'Address is missing a valid 6-digit postal PIN code.';
    }

    return {
      ...addr,
      city,
      latitude: finalLat,
      longitude: finalLng,
      isServiceable,
      serviceabilityStatus,
      serviceabilityWarning,
      verifiedPostalCode: postal,
      verifiedCityId: cityId,
    };
  }

  /**
   * List all saved addresses for a customer with live serviceability.
   */
  async getAddresses(customerId: string) {
    const addresses = await this.prisma.customerAddress.findMany({
      where: { customerId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    return Promise.all(addresses.map((addr) => this.augmentAddressWithCoverage(addr)));
  }

  /**
   * Get default address for a customer with live serviceability.
   */
  async getDefaultAddress(customerId: string) {
    const defaultAddress = await this.prisma.customerAddress.findFirst({
      where: { customerId, isDefault: true },
    });
    if (defaultAddress) return this.augmentAddressWithCoverage(defaultAddress);

    // Fallback to the latest saved address
    const latest = await this.prisma.customerAddress.findFirst({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
    });
    return latest ? this.augmentAddressWithCoverage(latest) : null;
  }

  /**
   * Create a new address for a customer with authoritative coverage check.
   */
  async createAddress(customerId: string, dto: CreateAddressDto) {
    const resolved = await this.coverageService.resolveAuthoritativePostalCode({
      completeAddress: dto.completeAddress,
      postalCode: dto.postalCode,
      latitude: dto.latitude,
      longitude: dto.longitude,
      city: dto.city,
      state: dto.state,
    });

    const cleanPostal = resolved.postalCode;
    let evalResult = null;
    let finalLat = dto.latitude ?? resolved.latitude ?? null;
    let finalLng = dto.longitude ?? resolved.longitude ?? null;
    let finalCity = resolved.city ?? dto.city ?? null;
    let resolutionProvenance = resolved.provenance;

    if (cleanPostal && cleanPostal.length === 6) {
      evalResult = await this.coverageService.evaluatePinCoverage(
        cleanPostal,
        CoverageChannel.RETAIL,
      );

      const postalRecord = await this.prisma.postalDirectory.findFirst({
        where: { postalCode: cleanPostal },
        include: { primaryCity: true },
      });

      if (postalRecord) {
        if (postalRecord.primaryCity?.name) {
          finalCity = postalRecord.primaryCity.name;
        } else if (postalRecord.postalDistrict) {
          finalCity = postalRecord.postalDistrict;
        }

        const centerLat = postalRecord.latitude ?? postalRecord.primaryCity?.centerLat ?? null;
        const centerLng = postalRecord.longitude ?? postalRecord.primaryCity?.centerLng ?? null;

        if (centerLat && centerLng) {
          if (!finalLat || !finalLng || (finalLat === 0 && finalLng === 0)) {
            finalLat = centerLat;
            finalLng = centerLng;
          } else {
            const discrepancyKm = calculateHaversineDistanceKm(finalLat, finalLng, centerLat, centerLng);
            if (discrepancyKm > 50.0) {
              this.logger.warn(
                `[createAddress] Cross-city coordinate mismatch (${discrepancyKm.toFixed(1)}km) for PIN ${cleanPostal}. Correcting to postal center (${centerLat}, ${centerLng})`,
              );
              finalLat = centerLat;
              finalLng = centerLng;
            }
          }
        }
      }
    }

    const serviceabilityStatus = evalResult
      ? evalResult.status
      : ServiceabilityStatus.UNAVAILABLE;
    const verifiedCityId = evalResult?.cityId || null;

    const saved = await this.prisma.$transaction(async (tx) => {
      const existingForTag = await tx.customerAddress.findFirst({
        where: { customerId, label: dto.label },
      });

      const existingCount = await tx.customerAddress.count({
        where: { customerId },
      });

      const shouldBeDefault =
        dto.isDefault ||
        existingCount === 0 ||
        existingForTag?.isDefault ||
        false;

      if (shouldBeDefault) {
        // Clear previous default
        await tx.customerAddress.updateMany({
          where: { customerId, isDefault: true },
          data: { isDefault: false },
        });
      }

      if (existingForTag) {
        // Replace existing address for this label slot!
        return tx.customerAddress.update({
          where: { id: existingForTag.id },
          data: {
            completeAddress: dto.completeAddress,
            landmark: dto.landmark,
            city: finalCity,
            state: dto.state ?? null,
            postalCode: cleanPostal,
            verifiedPostalCode: cleanPostal,
            verifiedCityId: verifiedCityId,
            serviceabilityStatus: serviceabilityStatus as any,
            resolutionProvenance: resolutionProvenance,
            lastResolvedAt: new Date(),
            latitude: finalLat,
            longitude: finalLng,
            isDefault: shouldBeDefault,
          },
        });
      }

      return tx.customerAddress.create({
        data: {
          customerId,
          label: dto.label,
          completeAddress: dto.completeAddress,
          landmark: dto.landmark,
          city: finalCity,
          state: dto.state ?? null,
          postalCode: cleanPostal,
          verifiedPostalCode: cleanPostal,
          verifiedCityId: verifiedCityId,
          serviceabilityStatus: serviceabilityStatus as any,
          resolutionProvenance: resolutionProvenance,
          lastResolvedAt: new Date(),
          latitude: finalLat,
          longitude: finalLng,
          isDefault: shouldBeDefault,
        },
      });
    });

    return this.augmentAddressWithCoverage(saved);
  }

  /**
   * Update an existing customer address.
   */
  async updateAddress(
    customerId: string,
    addressId: string,
    dto: UpdateAddressDto,
  ) {
    const address = await this.prisma.customerAddress.findUnique({
      where: { id: addressId },
    });

    if (!address || address.customerId !== customerId) {
      throw new NotFoundException('Address not found');
    }

    const resolved = await this.coverageService.resolveAuthoritativePostalCode({
      completeAddress: dto.completeAddress || address.completeAddress,
      postalCode:
        dto.postalCode !== undefined
          ? (dto.postalCode ? dto.postalCode.toString().replace(/\D/g, '').trim() : null)
          : (address.verifiedPostalCode || address.postalCode),
      latitude: dto.latitude !== undefined ? dto.latitude : address.latitude,
      longitude: dto.longitude !== undefined ? dto.longitude : address.longitude,
      city: dto.city !== undefined ? dto.city : address.city,
      state: dto.state !== undefined ? dto.state : address.state,
    });

    const cleanPostal = resolved.postalCode;
    let evalResult = null;
    let finalLat = dto.latitude !== undefined ? dto.latitude : (resolved.latitude ?? address.latitude);
    let finalLng = dto.longitude !== undefined ? dto.longitude : (resolved.longitude ?? address.longitude);
    let finalCity = dto.city !== undefined ? dto.city : (resolved.city ?? address.city);
    let resolutionProvenance = resolved.provenance;

    if (cleanPostal && cleanPostal.length === 6) {
      evalResult = await this.coverageService.evaluatePinCoverage(
        cleanPostal,
        CoverageChannel.RETAIL,
      );

      const postalRecord = await this.prisma.postalDirectory.findFirst({
        where: { postalCode: cleanPostal },
        include: { primaryCity: true },
      });

      if (postalRecord) {
        if (postalRecord.primaryCity?.name) {
          finalCity = postalRecord.primaryCity.name;
        } else if (postalRecord.postalDistrict) {
          finalCity = postalRecord.postalDistrict;
        }

        const centerLat = postalRecord.latitude ?? postalRecord.primaryCity?.centerLat ?? null;
        const centerLng = postalRecord.longitude ?? postalRecord.primaryCity?.centerLng ?? null;

        if (centerLat && centerLng) {
          if (!finalLat || !finalLng || (finalLat === 0 && finalLng === 0)) {
            finalLat = centerLat;
            finalLng = centerLng;
          } else {
            const discrepancyKm = calculateHaversineDistanceKm(finalLat, finalLng, centerLat, centerLng);
            if (discrepancyKm > 50.0) {
              this.logger.warn(
                `[updateAddress] Cross-city coordinate mismatch (${discrepancyKm.toFixed(1)}km) for PIN ${cleanPostal}. Correcting to postal center (${centerLat}, ${centerLng})`,
              );
              finalLat = centerLat;
              finalLng = centerLng;
            }
          }
        }
      }
    }

    const serviceabilityStatus = evalResult
      ? evalResult.status
      : ServiceabilityStatus.UNAVAILABLE;
    const verifiedCityId = evalResult?.cityId || address.verifiedCityId;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault) {
        await tx.customerAddress.updateMany({
          where: { customerId, isDefault: true },
          data: { isDefault: false },
        });
      }

      return tx.customerAddress.update({
        where: { id: addressId },
        data: {
          label: dto.label ?? address.label,
          completeAddress: dto.completeAddress ?? address.completeAddress,
          landmark:
            dto.landmark !== undefined ? dto.landmark : address.landmark,
          city: finalCity,
          state: dto.state ?? address.state,
          postalCode: cleanPostal,
          verifiedPostalCode: cleanPostal,
          verifiedCityId: verifiedCityId,
          serviceabilityStatus: serviceabilityStatus as any,
          resolutionProvenance: resolutionProvenance,
          lastResolvedAt: new Date(),
          latitude: finalLat,
          longitude: finalLng,
          isDefault:
            dto.isDefault !== undefined ? dto.isDefault : address.isDefault,
        },
      });
    });

    return this.augmentAddressWithCoverage(updated);
  }

  /**
   * Delete an address.
   */
  async deleteAddress(customerId: string, addressId: string) {
    const address = await this.prisma.customerAddress.findUnique({
      where: { id: addressId },
    });

    if (!address || address.customerId !== customerId) {
      throw new NotFoundException('Address not found');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.customerAddress.delete({
        where: { id: addressId },
      });

      if (address.isDefault) {
        // Assign default to next available address
        const nextAddress = await tx.customerAddress.findFirst({
          where: { customerId },
          orderBy: { createdAt: 'desc' },
        });
        if (nextAddress) {
          await tx.customerAddress.update({
            where: { id: nextAddress.id },
            data: { isDefault: true },
          });
        }
      }

      return { success: true };
    });
  }

  /**
   * Explicitly set an address as default.
   */
  async setDefaultAddress(customerId: string, addressId: string) {
    const address = await this.prisma.customerAddress.findUnique({
      where: { id: addressId },
    });

    if (!address || address.customerId !== customerId) {
      throw new NotFoundException('Address not found');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.customerAddress.updateMany({
        where: { customerId, isDefault: true },
        data: { isDefault: false },
      });

      return tx.customerAddress.update({
        where: { id: addressId },
        data: { isDefault: true },
      });
    });
  }
}
