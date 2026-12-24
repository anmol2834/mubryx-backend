import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { OffersService } from './offers.service';
import { ValidateOfferDto } from './dto/offers.dto';

@Controller('offers')
@UseGuards(JwtAuthGuard)
export class OffersController {
  constructor(private readonly offers: OffersService) {}

  @Get('available')
  getAvailable(
    @CurrentUser() user: { id: string },
    @Query('city') city?: string,
  ) {
    return this.offers.getAvailableOffers(user.id, { city });
  }

  @Post('validate')
  @HttpCode(HttpStatus.OK)
  validate(
    @CurrentUser() user: { id: string },
    @Body() body: ValidateOfferDto,
  ) {
    return this.offers.validateCouponForUser(user.id, body.code, {
      items: body.items,
      city: body.city,
    });
  }
}
