import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { AdminCatalogService, AdminRequestContext } from '../services/admin-catalog.service';
import {
  CreateCategoryDto,
  CreateServiceDto,
  CreateSubCategoryDto,
  UpdateCategoryDto,
  UpdateServiceDto,
  UpdateSubCategoryDto,
} from '../dto/admin-catalog.dto';
import { AdminServicesQueryDto } from '../dto/admin-query.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { CatalogMediaScope, MAX_CATALOG_IMAGE_BYTES } from '../../catalog/catalog-media.util';

function buildAdminContext(user: any, req: FastifyRequest): AdminRequestContext {
  const adminUserId = user?.userId || user?.sub || user?.id;
  const ipAddress =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    '127.0.0.1';
  const userAgent = (req.headers['user-agent'] as string) || 'Unknown';
  const requestId = (req.headers['x-request-id'] as string) || (req as any).id;
  return { adminUserId, ipAddress, userAgent, requestId };
}

@ApiTags('Admin Catalog')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/catalog')
export class AdminCatalogController {
  constructor(private readonly catalogService: AdminCatalogService) {}

  @Post('media/upload')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Upload a catalogue image (JPEG, PNG, WebP) to private S3' })
  async uploadMedia(
    @Query('scope') scope: string,
    @Query('entityId') entityId: string | undefined,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const allowed: CatalogMediaScope[] = ['services', 'categories', 'subcategories'];
    const cleanScope = (scope || 'services').trim().toLowerCase() as CatalogMediaScope;
    if (!allowed.includes(cleanScope)) {
      throw new BadRequestException('Scope must be one of: services, categories, subcategories.');
    }

    const file = await (req as any).file?.({
      limits: { fileSize: MAX_CATALOG_IMAGE_BYTES },
    });
    if (!file) {
      throw new BadRequestException('Please attach an image file under multipart field "file".');
    }

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      throw new BadRequestException('Uploaded image exceeds the 5 MB limit or stream failed.');
    }

    return this.catalogService.uploadCatalogImage({
      scope: cleanScope,
      entityId,
      buffer,
      declaredMimeType: file.mimetype,
      ctx: buildAdminContext(user, req),
    });
  }

  @Get('categories')
  @ApiOperation({ summary: 'List all categories with accurate counts and effective status' })
  async getCategories() {
    return this.catalogService.getCategories();
  }

  @Post('categories')
  @ApiOperation({ summary: 'Create a category' })
  async createCategory(
    @Body() dto: CreateCategoryDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.createCategory(dto, buildAdminContext(user, req));
  }

  @Patch('categories/:id')
  @ApiOperation({ summary: 'Update a category' })
  async updateCategory(
    @Param('id') id: string,
    @Body() dto: UpdateCategoryDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.updateCategory(id, dto, buildAdminContext(user, req));
  }

  @Get('subcategories')
  @ApiOperation({ summary: 'List subcategories (optionally by categoryId)' })
  async getSubCategories(@Query('categoryId') categoryId?: string) {
    return this.catalogService.getSubCategories(categoryId);
  }

  @Post('subcategories')
  @ApiOperation({ summary: 'Create a subcategory' })
  async createSubCategory(
    @Body() dto: CreateSubCategoryDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.createSubCategory(dto, buildAdminContext(user, req));
  }

  @Patch('subcategories/:id')
  @ApiOperation({ summary: 'Update a subcategory (including image and hierarchy)' })
  async updateSubCategory(
    @Param('id') id: string,
    @Body() dto: UpdateSubCategoryDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.updateSubCategory(id, dto, buildAdminContext(user, req));
  }

  @Get('services')
  @ApiOperation({ summary: 'List, filter, sort, and paginate services' })
  async getServices(@Query() query: AdminServicesQueryDto) {
    return this.catalogService.getServices(query);
  }

  @Get('services/:id')
  @ApiOperation({ summary: 'Get full service details for editing' })
  async getServiceById(@Param('id') id: string) {
    return this.catalogService.getServiceById(id);
  }

  @Get('services/:id/history')
  @ApiOperation({ summary: 'Get audit change history for a service' })
  async getServiceHistory(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.catalogService.getServiceHistory(
      id,
      page ? Number(page) : 1,
      limit ? Number(limit) : 25,
    );
  }

  @Post('services')
  @ApiOperation({ summary: 'Create a service' })
  async createService(
    @Body() dto: CreateServiceDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.createService(dto, buildAdminContext(user, req));
  }

  @Patch('services/:id')
  @ApiOperation({ summary: 'Update a service with optimistic concurrency control' })
  async updateService(
    @Param('id') id: string,
    @Body() dto: UpdateServiceDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.updateService(id, dto, buildAdminContext(user, req));
  }

  @Delete('services/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Safely pause/deactivate a service' })
  async deleteService(
    @Param('id') id: string,
    @Query('reason') reason: string | undefined,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    return this.catalogService.deleteService(id, buildAdminContext(user, req), reason);
  }
}
