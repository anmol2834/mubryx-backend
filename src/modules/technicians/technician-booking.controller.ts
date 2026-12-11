import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Delete,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { TechnicianBookingService } from './technician-booking.service';
import { EstimateRevisionService } from '../diagnostics/estimate-revision.service';
import { CreateEstimateRevisionDto } from '../diagnostics/dto/estimate-revision.dto';
import { BookingStatus } from '../../generated/prisma/client';

import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
function getUserIdFromUser(user: any): string {
  const userId = user?.userId || user?.sub || user?.id;
  if (!userId) {
    throw new BadRequestException('Invalid or missing user context in token');
  }
  return userId;
}

@ApiTags('Technician Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Roles(UserRole.TECHNICIAN)
@Controller('technicians/bookings')
export class TechnicianBookingController {
  constructor(
    private readonly technicianBookingService: TechnicianBookingService,
    private readonly estimateRevisionService: EstimateRevisionService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List technician active and completed bookings' })
  async getBookings(
    @CurrentUser() user: any,
    @Query('tab') tab?: 'active' | 'completed',
  ) {
    const userId = getUserIdFromUser(user);
    return this.technicianBookingService.getTechnicianBookings(userId, tab);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get details of a specific booking assigned to technician',
  })
  async getBookingById(@CurrentUser() user: any, @Param('id') id: string) {
    const userId = getUserIdFromUser(user);
    return this.technicianBookingService.getTechnicianBookingById(userId, id);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Update booking status' })
  async updateBookingStatus(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body('status') status: BookingStatus,
    @Body('otp') otp?: string,
  ) {
    const userId = getUserIdFromUser(user);
    if (!status) {
      throw new BadRequestException('Status is required');
    }
    return this.technicianBookingService.updateBookingStatus(
      userId,
      id,
      status,
      otp,
    );
  }

  @Post(':id/request-review')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Request customer review when technician clicks End Service',
  })
  async requestReview(@CurrentUser() user: any, @Param('id') id: string) {
    const userId = getUserIdFromUser(user);
    return this.technicianBookingService.requestReview(userId, id);
  }

  @Post(':id/generate-happy-code')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate Happy Code for booking completion' })
  async generateHappyCode(@CurrentUser() user: any, @Param('id') id: string) {
    const userId = getUserIdFromUser(user);
    return this.technicianBookingService.generateHappyCode(userId, id);
  }

  @Get(':id/items/:itemId/parts')
  @ApiOperation({ summary: 'Search the parts that fit one service item of the booking' })
  async searchSpareParts(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Query('q') q?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const userId = getUserIdFromUser(user);
    return this.technicianBookingService.searchSpareParts(userId, id, itemId, {
      q: typeof q === 'string' ? q.slice(0, 120) : undefined,
      cursor: typeof cursor === 'string' && cursor ? cursor : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post(':id/spare-parts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Record a spare part on a service item: a catalogue part (partId) or a free-text part sent for verification',
  })
  async addSparePart(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body()
    item: {
      bookingItemId?: string;
      partId?: string;
      name?: string;
      category?: string;
      unitPrice?: number;
      quantity: number;
      unit?: string;
      idempotencyKey?: string;
    },
  ) {
    const userId = getUserIdFromUser(user);
    if (!item || typeof item !== 'object' || (!item.partId && !item.name) || item.quantity === undefined) {
      throw new BadRequestException('Invalid spare part data');
    }
    for (const k of ['bookingItemId', 'partId', 'name', 'category', 'unit', 'idempotencyKey'] as const) {
      if (item[k] !== undefined && item[k] !== null && typeof item[k] !== 'string') {
        throw new BadRequestException(`Invalid ${k}`);
      }
    }
    return this.technicianBookingService.addSparePart(userId, id, item);
  }

  @Patch(':id/spare-parts/:partId')
  @ApiOperation({ summary: 'Update spare part quantity' })
  async updateSparePartQuantity(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('partId') partId: string,
    @Body('quantity') quantity: number,
  ) {
    const userId = getUserIdFromUser(user);
    if (quantity === undefined || quantity === null) {
      throw new BadRequestException('Invalid quantity');
    }
    return this.technicianBookingService.updateSparePartQuantity(
      userId,
      id,
      partId,
      quantity,
    );
  }

  @Delete(':id/spare-parts/:partId')
  @ApiOperation({ summary: 'Remove a spare part' })
  async removeSparePart(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('partId') partId: string,
  ) {
    const userId = getUserIdFromUser(user);
    return this.technicianBookingService.removeSparePart(userId, id, partId);
  }

  @Post(':id/estimates')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Submit itemized estimate revision for extra issues / physical damage',
  })
  async createEstimateRevision(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CreateEstimateRevisionDto,
  ) {
    const userId = getUserIdFromUser(user);
    const userRole = user.role || 'TECHNICIAN';
    return this.estimateRevisionService.recordEstimateRevision(
      userId,
      userRole,
      id,
      dto,
    );
  }

  @Get(':id/estimates')
  @ApiOperation({ summary: 'Get all estimate revisions for a booking' })
  async getEstimateRevisions(@CurrentUser() user: any, @Param('id') id: string) {
    return this.estimateRevisionService.getEstimateRevisionsForUser(user, id);
  }
}
