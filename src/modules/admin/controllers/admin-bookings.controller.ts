import {
  Controller,
  Get,
  Patch,
  Post,
  Param,
  Query,
  Body,
  UseGuards,
  Req,
  Res,
  Headers,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { FastifyRequest } from 'fastify';
import { AdminBookingsService } from '../services/admin-bookings.service';
import { BookingService } from '../../booking/booking.service';
import { AdminBookingsQueryDto } from '../dto/admin-query.dto';
import { AdminUpdateBookingStatusDto } from '../dto/update-booking-status.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

function getIpAndAgent(req: FastifyRequest) {
  const ip =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    '127.0.0.1';
  const userAgent = req.headers['user-agent'] || 'Unknown';
  return { ip, userAgent };
}

@ApiTags('Admin Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/bookings')
export class AdminBookingsController {
  constructor(
    private readonly bookingsService: AdminBookingsService,
    private readonly customerBookingService: BookingService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List and filter platform bookings' })
  async getBookings(@Query() query: AdminBookingsQueryDto, @Query('refresh') refresh?: string) {
    return this.bookingsService.getBookings(query, refresh === 'true');
  }

  @Get('live-ops')
  @ApiOperation({ summary: 'High-performance real-time active dispatch stream for Live Operations Air-Traffic Control' })
  async getLiveOps(@Query('refresh') refresh?: string) {
    return this.bookingsService.getLiveOps(refresh === 'true');
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get booking details by ID' })
  async getBookingById(@Param('id') id: string, @Query('refresh') refresh?: string) {
    return this.bookingsService.getBookingById(id, refresh === 'true');
  }

  @Get(':id/invoice')
  @ApiOperation({ summary: 'Download/stream tax invoice PDF from S3 for Admin' })
  async downloadBookingInvoice(
    @Param('id') id: string,
    @Headers('authorization') authorization: string,
    @Res() res: any,
  ) {
    return this.customerBookingService.streamInvoice(id, res, { authorization });
  }

  @Post(':id/spare-parts/:partId/decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm (with the selling price per unit) or reject a part waiting for verification' })
  async decideSparePart(
    @Param('id') id: string,
    @Param('partId') partId: string,
    @Body() body: { decision?: string; unitPrice?: number; reason?: string },
    @CurrentUser() user: any,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    return this.bookingsService.decideSparePart(adminUserId, id, partId, body ?? {});
  }

  @Patch(':id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authoritative status update / cancellation for booking' })
  async updateBookingStatus(
    @Param('id') id: string,
    @Body() dto: AdminUpdateBookingStatusDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.bookingsService.updateBookingStatus(id, dto, adminUserId, ip, userAgent);
  }
}
