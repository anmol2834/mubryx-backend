import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod, ScheduleMode } from '@prisma/client';

export class CheckoutDto {
  @ApiPropertyOptional({ example: 'address-uuid-123' })
  addressId?: string;

  @ApiPropertyOptional({ enum: ScheduleMode, default: ScheduleMode.NOW })
  scheduleMode?: ScheduleMode;

  @ApiPropertyOptional({ example: '2026-08-10' })
  scheduledDate?: string;

  @ApiPropertyOptional({ example: '10:00 AM - 12:00 PM' })
  scheduledTime?: string;

  @ApiPropertyOptional({ enum: PaymentMethod, default: PaymentMethod.CASH })
  paymentMethod?: PaymentMethod;

  @ApiPropertyOptional({ example: 'Ring doorbell twice' })
  notes?: string;

  @ApiPropertyOptional({ example: 1, description: 'Expected cart version for conflict prevention' })
  expectedCartVersion?: number;

  @ApiPropertyOptional({ example: 'idem-uuid-998811', description: 'Unique key to prevent duplicate booking creation on retries' })
  idempotencyKey?: string;
}
