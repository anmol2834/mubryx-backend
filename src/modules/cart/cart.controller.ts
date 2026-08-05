import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CartService } from './cart.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AddCartItemDto } from './dto/add-cart-item.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';

@ApiTags('Persistent Cart')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('cart')
export class CartController {
  constructor(private readonly cartService: CartService) {}

  @Get()
  @ApiOperation({ summary: 'Get active cart with real-time price & tax calculations' })
  async getCart(@CurrentUser() user: any) {
    return this.cartService.getCartSummary(user.id);
  }

  @Post('items')
  @ApiOperation({ summary: 'Add an item/service to active persistent cart' })
  async addItem(@CurrentUser() user: any, @Body() dto: AddCartItemDto) {
    return this.cartService.addItem(user.id, dto);
  }

  @Patch('items/:id')
  @ApiOperation({ summary: 'Update cart item quantity with optimistic lock checks' })
  async updateItem(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() dto: UpdateCartItemDto,
  ) {
    return this.cartService.updateItem(user.id, id, dto);
  }

  @Delete('items/:id')
  @ApiOperation({ summary: 'Remove an item from active cart' })
  async removeItem(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Query('expectedVersion') expectedVersion?: string,
  ) {
    const versionNum = expectedVersion ? parseInt(expectedVersion, 10) : undefined;
    return this.cartService.removeItem(user.id, id, versionNum);
  }

  @Post('coupon')
  @ApiOperation({ summary: 'Apply a promotional coupon to active cart' })
  async applyCoupon(@CurrentUser() user: any, @Body('code') code: string) {
    return this.cartService.applyCoupon(user.id, code);
  }

  @Delete('coupon')
  @ApiOperation({ summary: 'Remove applied coupon from active cart' })
  async removeCoupon(@CurrentUser() user: any) {
    return this.cartService.removeCoupon(user.id);
  }
}
