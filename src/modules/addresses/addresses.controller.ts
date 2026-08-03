import { Controller, Get, Post, Put, Delete, Body, Param, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AddressesService } from './addresses.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CreateAddressDto } from './dto/create-address.dto';

@ApiTags('Addresses')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('addresses')
export class AddressesController {
  constructor(private readonly addressesService: AddressesService) {}

  @Get()
  @ApiOperation({ summary: 'Get current user saved addresses' })
  async getUserAddresses(@CurrentUser() user: any) {
    return this.addressesService.getUserAddresses(user.id);
  }

  @Post()
  @ApiOperation({ summary: 'Save a new address' })
  async createAddress(@CurrentUser() user: any, @Body() dto: CreateAddressDto) {
    return this.addressesService.createAddress(user.id, dto);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update an existing saved address' })
  async updateAddress(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() dto: Partial<CreateAddressDto>,
  ) {
    return this.addressesService.updateAddress(id, user.id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a saved address' })
  async deleteAddress(@Param('id') id: string, @CurrentUser() user: any) {
    return this.addressesService.deleteAddress(id, user.id);
  }
}
