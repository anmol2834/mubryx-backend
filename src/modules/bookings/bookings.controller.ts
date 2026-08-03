import { Controller, Get, Post, Body, Param, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { BookingsService } from './bookings.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CreateBookingDto } from './dto/create-booking.dto';

@ApiTags('Bookings & Tracking')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new service booking' })
  async createBooking(@CurrentUser() user: any, @Body() dto: CreateBookingDto) {
    return this.bookingsService.createBooking(user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get current user booking history' })
  async getUserBookings(@CurrentUser() user: any) {
    return this.bookingsService.getUserBookings(user.id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get booking details by ID' })
  async getBookingById(@Param('id') id: string, @CurrentUser() user: any) {
    return this.bookingsService.getBookingById(id, user.id);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel an active booking' })
  async cancelBooking(@Param('id') id: string, @CurrentUser() user: any) {
    return this.bookingsService.cancelBooking(id, user.id);
  }

  @Get(':id/track')
  @ApiOperation({ summary: 'Track real-time booking status and technician assignment' })
  async trackBooking(@Param('id') id: string, @CurrentUser() user: any) {
    return this.bookingsService.trackBooking(id, user.id);
  }
}
