import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { FastifyRequest } from 'fastify';
import { AdminCatalogService } from '../services/admin-catalog.service';
import {
  CreateCategoryDto,
  UpdateCategoryDto,
  CreateSubCategoryDto,
  CreateServiceDto,
  UpdateServiceDto,
  UpdateSubCategoryDto,
} from '../dto/admin-catalog.dto';
import { AdminServicesQueryDto } from '../dto/admin-query.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';

function getIpAndAgent(req: FastifyRequest) {
  const ip =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    '127.0.0.1';
  const userAgent = req.headers['user-agent'] || 'Unknown';
  return { ip, userAgent };
}

@ApiTags('Admin Catalog')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('admin/catalog')
export class AdminCatalogController {
  constructor(private readonly catalogService: AdminCatalogService) {}

  @Get('categories')
  @ApiOperation({ summary: 'List all categories' })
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
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.createCategory(dto, adminUserId, ip, userAgent);
  }

  @Patch('categories/:id')
  @ApiOperation({ summary: 'Update a category' })
  async updateCategory(
    @Param('id') id: string,
    @Body() dto: UpdateCategoryDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.updateCategory(id, dto, adminUserId, ip, userAgent);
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
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.createSubCategory(dto, adminUserId, ip, userAgent);
  }

  @Patch('subcategories/:id')
  @ApiOperation({ summary: 'Update a subcategory' })
  async updateSubCategory(
    @Param('id') id: string,
    @Body() dto: UpdateSubCategoryDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.updateSubCategory(id, dto, adminUserId, ip, userAgent);
  }

  @Get('services')
  @ApiOperation({ summary: 'List and filter services' })
  async getServices(@Query() query: AdminServicesQueryDto) {
    return this.catalogService.getServices(query);
  }

  @Post('services')
  @ApiOperation({ summary: 'Create a service' })
  async createService(
    @Body() dto: CreateServiceDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.createService(dto, adminUserId, ip, userAgent);
  }

  @Patch('services/:id')
  @ApiOperation({ summary: 'Update a service' })
  async updateService(
    @Param('id') id: string,
    @Body() dto: UpdateServiceDto,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.updateService(id, dto, adminUserId, ip, userAgent);
  }

  @Delete('services/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Deactivate a service' })
  async deleteService(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Req() req: FastifyRequest,
  ) {
    const adminUserId = user?.userId || user?.sub || user?.id;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.catalogService.deleteService(id, adminUserId, ip, userAgent);
  }
}
