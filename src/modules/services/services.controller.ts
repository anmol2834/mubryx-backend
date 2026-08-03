import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { ServicesService } from './services.service';
import { Public } from '../auth/decorators/public.decorator';

@ApiTags('Categories & Services')
@Controller()
export class ServicesController {
  constructor(private readonly servicesService: ServicesService) {}

  @Public()
  @Get('categories')
  @ApiOperation({ summary: 'Get all service categories' })
  async getCategories() {
    return this.servicesService.getCategories();
  }

  @Public()
  @Get('services')
  @ApiOperation({ summary: 'Get all services (supports categoryId filter and search query)' })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  async getServices(
    @Query('categoryId') categoryId?: string,
    @Query('search') search?: string,
  ) {
    return this.servicesService.getServices(categoryId, search);
  }

  @Public()
  @Get('services/:id')
  @ApiOperation({ summary: 'Get service details by ID' })
  async getServiceById(@Param('id') id: string) {
    return this.servicesService.getServiceById(id);
  }
}
