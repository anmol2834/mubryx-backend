import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import { BookingService } from './booking.service';
import { AssignmentService } from './assignment.service';
import { DispatchService } from './dispatch.service';
import { CreateBookingDto } from './dto/create-booking.dto';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { EstimateRevisionService } from '../diagnostics/estimate-revision.service';
import { EstimateDecisionDto } from '../diagnostics/dto/estimate-revision.dto';

import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '../../common/enums/user-role.enum';
function getCustomerId(user: any): string {
  const id = user?.userId || user?.sub || user?.id;
  if (!id)
    throw new UnauthorizedException('Invalid or missing user context in token');
  return id;
}

@Controller('bookings')
@UseGuards(JwtAuthGuard)
export class BookingController {
  constructor(
    private readonly bookingService: BookingService,
    private readonly assignmentService: AssignmentService,
    private readonly estimateRevisionService: EstimateRevisionService,
    private readonly dispatchService: DispatchService,
  ) {}

  /**
   * POST /bookings
   * Create a new booking from the customer's active cart.
   * Transactional: validates cart + address + services → creates booking → clears cart.
   * Idempotent: same idempotencyKey returns existing booking.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  async createBooking(@CurrentUser() user: any, @Body() dto: CreateBookingDto) {
    const customerId = getCustomerId(user);
    return this.bookingService.createBooking(customerId, dto);
  }

  /**
   * GET /bookings
   * List customer's bookings. Optional ?tab=upcoming|completed
   */
  @Get()
  async getBookings(
    @CurrentUser() user: any,
    @Query('tab') tab?: 'upcoming' | 'completed',
    @Query('status') status?: string,
  ) {
    const customerId = getCustomerId(user);
    return this.bookingService.getBookings(customerId, {
      tab,
      status: status as any,
    });
  }

  /**
   * GET /bookings/:id/technician-view
   * Technician reads current authoritative booking state after receiving a notification tap.
   * Authorization: technician must have a BookingDispatch record for this booking.
   * Returns booking data + technician's dispatch status so the frontend can determine
   * whether acceptance is still possible.
   */
  @Roles(UserRole.TECHNICIAN)
  @Get(':id/technician-view')
  async getBookingForTechnician(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    const technicianUserId = getCustomerId(user);
    return this.bookingService.getBookingForTechnician(technicianUserId, id);
  }

  /**
   * GET /bookings/:id
   * Get booking details by internal ID (includes status history).
   */
  @Get(':id')
  async getBookingById(@CurrentUser() user: any, @Param('id') id: string) {
    const customerId = getCustomerId(user);
    return this.bookingService.getBookingById(customerId, id);
  }

  /**
   * GET /bookings/:id/invoice
   * Public invoice stream and download endpoint.
   * Directly delivers the legal tax PDF to any browser or device.
   */
  @Public()
  @Get(':id/invoice')
  async downloadInvoice(
    @Param('id') id: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Headers('authorization') authorization: string,
    @Res() res: any,
  ) {
    return this.bookingService.streamInvoice(id, res, { exp, sig, authorization });
  }

  @Public()
  @Get(':id/invoice/download')
  async downloadInvoiceAlias(
    @Param('id') id: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Headers('authorization') authorization: string,
    @Res() res: any,
  ) {
    return this.bookingService.streamInvoice(id, res, { exp, sig, authorization });
  }

  /**
   * GET /bookings/:id/invoice-url
   * Authenticated endpoint to obtain/refresh a short-lived signed invoice download link.
   */
  @Get(':id/invoice-url')
  async getInvoiceDownloadUrl(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    return this.bookingService.getSignedInvoiceLink(user, id);
  }

  /**
   * POST /bookings/:id/cancel
   * Cancel an eligible booking. Allowed statuses: PENDING_MATCHING, TECHNICIAN_SEARCHING, TECHNICIAN_ASSIGNED.
   */
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelBooking(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CancelBookingDto,
  ) {
    const customerId = getCustomerId(user);
    return this.bookingService.cancelBooking(customerId, id, dto);
  }

  /**
   * POST /bookings/:id/accept
   * Technician accepts a dispatched booking or service item.
   */
  @Roles(UserRole.TECHNICIAN)
  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  async acceptBooking(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body?: { bookingItemId?: string },
  ) {
    const technicianUserId = getCustomerId(user);
    return this.assignmentService.acceptBooking(
      technicianUserId,
      id,
      body?.bookingItemId,
    );
  }

  /**
   * POST /bookings/items/:itemId/accept
   * Technician accepts a specific dispatched service item.
   */
  @Roles(UserRole.TECHNICIAN)
  @Post('items/:itemId/accept')
  @HttpCode(HttpStatus.OK)
  async acceptBookingItem(
    @CurrentUser() user: any,
    @Param('itemId') itemId: string,
  ) {
    const technicianUserId = getCustomerId(user);
    return this.assignmentService.acceptBooking(
      technicianUserId,
      itemId,
      itemId,
    );
  }

  /**
   * POST /bookings/:id/reject
   * Technician rejects a dispatched booking or service item.
   */
  @Roles(UserRole.TECHNICIAN)
  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  async rejectBooking(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body?: { bookingItemId?: string },
  ) {
    const technicianUserId = getCustomerId(user);
    return this.assignmentService.rejectBooking(
      technicianUserId,
      id,
      body?.bookingItemId,
    );
  }

  /**
   * POST /bookings/items/:itemId/reject
   * Technician rejects a specific dispatched service item.
   */
  @Roles(UserRole.TECHNICIAN)
  @Post('items/:itemId/reject')
  @HttpCode(HttpStatus.OK)
  async rejectBookingItem(
    @CurrentUser() user: any,
    @Param('itemId') itemId: string,
  ) {
    const technicianUserId = getCustomerId(user);
    return this.assignmentService.rejectBooking(
      technicianUserId,
      itemId,
      itemId,
    );
  }

  /**
   * GET /bookings/:id/estimates
   * Customer views all estimate revisions for their booking.
   */
  @Get(':id/estimates')
  async getEstimateRevisions(@CurrentUser() user: any, @Param('id') id: string) {
    return this.estimateRevisionService.getEstimateRevisionsForUser(user, id);
  }

  /**
   * POST /bookings/:id/estimates/:revisionNumber/decision
   * Customer or Admin approves or rejects an estimate revision.
   * On approval, the single authoritative ledger updates and recalculates total/tax.
   */
  @Post(':id/estimates/:revisionNumber/decision')
  @HttpCode(HttpStatus.OK)
  async decideEstimate(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('revisionNumber') revisionNumber: string,
    @Body() dto: EstimateDecisionDto,
  ) {
    const userId = getCustomerId(user);
    const userRole = user.role || 'CUSTOMER';
    return this.estimateRevisionService.approveOrRejectRevision(
      userId,
      userRole,
      id,
      parseInt(revisionNumber, 10),
      dto.decision,
      dto.reason,
    );
  }

  /**
   * POST /bookings/:id/redispatch
   * Trigger geo-dispatch for a booking (e.g. after adding coordinates or retry).
   */
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post(':id/redispatch')
  @HttpCode(HttpStatus.OK)
  async redispatchBooking(@Param('id') id: string) {
    return this.dispatchService.dispatchBooking(id);
  }
}
