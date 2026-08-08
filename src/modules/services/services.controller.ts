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
  @Get('categories/:id')
  @ApiOperation({ summary: 'Get category details by ID' })
  async getCategoryById(@Param('id') id: string) {
    return this.servicesService.getCategoryById(id);
  }

  @Public()
  @Get('services')
  @ApiOperation({ summary: 'Get all services (supports categoryId filter, search query, and isPopular flag)' })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'isPopular', required: false, type: Boolean })
  async getServices(
    @Query('categoryId') categoryId?: string,
    @Query('search') search?: string,
    @Query('isPopular') isPopular?: string,
  ) {
    return this.servicesService.getServices(categoryId, search, isPopular === 'true');
  }

  @Public()
  @Get('services/:id')
  @ApiOperation({ summary: 'Get service details by ID' })
  async getServiceById(@Param('id') id: string) {
    return this.servicesService.getServiceById(id);
  }
}
