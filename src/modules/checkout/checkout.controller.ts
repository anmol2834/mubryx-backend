import { Controller, Post, Get, Patch, Body, Param, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiOkResponse, ApiCreatedResponse } from '@nestjs/swagger';
import { CheckoutService } from './checkout.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AttachAddressDto, AttachScheduleDto } from './dto/checkout-session.dto';

@ApiTags('Checkout Direct')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('checkout')
export class CheckoutDirectController {
  constructor(private readonly checkoutService: CheckoutService) {}

  @Post()
  @ApiOperation({ summary: 'One-click checkout from active cart' })
  @ApiCreatedResponse({ description: 'Returns the newly created booking' })
  async directCheckout(@CurrentUser() user: any, @Body() payload: any) {
    return this.checkoutService.directCheckout(user.id, payload);
  }
}

@ApiTags('Checkout Pipeline')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('checkout/session')
export class CheckoutController {
  constructor(private readonly checkoutService: CheckoutService) {}

  @Post()
  @ApiOperation({ summary: 'Initialize a new checkout session from the active cart' })
  @ApiCreatedResponse({ description: 'Returns the newly created or existing valid checkout session' })
  async createSession(@CurrentUser() user: any) {
    return this.checkoutService.initializeSession(user.id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get checkout session summary (runs partial validation)' })
  @ApiOkResponse({ description: 'Returns the checkout session details' })
  async getSession(@CurrentUser() user: any, @Param('id', ParseUUIDPipe) sessionId: string) {
    return this.checkoutService.getSession(user.id, sessionId);
  }

  @Patch(':id/address')
  @ApiOperation({ summary: 'Attach an address to the checkout session' })
  async attachAddress(
    @CurrentUser() user: any,
    @Param('id', ParseUUIDPipe) sessionId: string,
    @Body() dto: AttachAddressDto
  ) {
    return this.checkoutService.attachAddress(user.id, sessionId, dto.addressId);
  }

  @Patch(':id/schedule')
  @ApiOperation({ summary: 'Attach a schedule (date/time) to the checkout session' })
  async attachSchedule(
    @CurrentUser() user: any,
    @Param('id', ParseUUIDPipe) sessionId: string,
    @Body() dto: AttachScheduleDto
  ) {
    return this.checkoutService.attachSchedule(user.id, sessionId, dto.scheduledDate, dto.scheduledTime);
  }

  @Post(':id/validate')
  @ApiOperation({ summary: 'Run full validation pipeline on the checkout session' })
  async validateSession(@CurrentUser() user: any, @Param('id', ParseUUIDPipe) sessionId: string) {
    return this.checkoutService.validateSession(user.id, sessionId);
  }
}
