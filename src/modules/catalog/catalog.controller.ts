import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { CatalogService } from './catalog.service';
import { Public } from '../../common/decorators/public.decorator';

@Controller()
export class CatalogController {
  constructor(private readonly catalogService: CatalogService) {}

  @Public()
  @Get('catalog/home')
  @Header(
    'Cache-Control',
    'public, max-age=60, s-maxage=86400, stale-while-revalidate=604800',
  )
  async getHomeCatalog() {
    return this.catalogService.getHomeCatalog();
  }

  @Public()
  @Get('catalog')
  async getCatalog() {
    return this.catalogService.getCatalog();
  }

  @Public()
  @Get('categories')
  async getCategories(
    @Query('placement') placement?: string,
    @Query('parentId') parentId?: string,
    @Query('rootOnly') rootOnly?: string,
  ) {
    return this.catalogService.getCategories({
      placement,
      parentId: parentId === 'null' ? null : parentId,
      rootOnly: rootOnly === 'true',
    });
  }

  @Public()
  @Get(['categories/:idOrSlug', 'catalog/:idOrSlug'])
  async getCategoryByIdOrSlug(@Param('idOrSlug') idOrSlug: string) {
    return this.catalogService.getCategoryByIdOrSlug(idOrSlug);
  }

  @Public()
  @Get('services')
  async getServices(
    @Query('categoryId') categoryId?: string,
    @Query('parentId') parentId?: string,
    @Query('search') search?: string,
    @Query('isPopular') isPopular?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.catalogService.getServices({
      categoryId,
      parentId,
      search,
      isPopular: isPopular === 'true',
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Public()
  @Get('services/:id')
  async getServiceById(@Param('id') id: string) {
    return this.catalogService.getServiceById(id);
  }
}
