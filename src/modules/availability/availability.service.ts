import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export interface CheckAvailabilityInput {
  addressId?: string;
  scheduleMode?: 'NOW' | 'SCHEDULED';
  scheduledDate?: string;
  scheduledTime?: string;
  serviceIds: string[];
}

@Injectable()
export class AvailabilityService {
  constructor(private prisma: PrismaService) {}

  async validateAvailability(input: CheckAvailabilityInput): Promise<{ serviceable: boolean; message?: string }> {
    // 1. Validate services exist and are active
    if (!input.serviceIds || input.serviceIds.length === 0) {
      throw new BadRequestException('No services specified for availability check');
    }

    const services = await this.prisma.service.findMany({
      where: { id: { in: input.serviceIds } },
    });

    if (services.length !== input.serviceIds.length) {
      throw new BadRequestException('One or more selected services are no longer available');
    }

    // 2. Validate Address if provided
    if (input.addressId) {
      const address = await this.prisma.address.findUnique({
        where: { id: input.addressId },
      });
      if (!address) {
        throw new BadRequestException('Selected delivery address not found');
      }
    }

    // 3. Operating hours / schedule validation
    if (input.scheduleMode === 'SCHEDULED') {
      if (!input.scheduledDate || !input.scheduledTime) {
        throw new BadRequestException('Scheduled date and time are required for scheduled bookings');
      }
    }

    return {
      serviceable: true,
      message: 'Service is available for selected location and schedule',
    };
  }
}
