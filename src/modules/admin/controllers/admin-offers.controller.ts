import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { OffersService } from '../../offers/offers.service';
import {
  AdminOfferQueryDto,
  CreateOfferDto,
  UpdateOfferDto,
  UpdateOfferStatusDto,
} from '../../offers/dto/offers.dto';
import { AuditLogService } from '../services/audit-log.service';

@Controller('admin/offers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
export class AdminOffersController {
  constructor(
    private readonly offers: OffersService,
    private readonly audit: AuditLogService,
  ) {}

  @Get()
  list(@Query() query: AdminOfferQueryDto) {
    return this.offers.listAdmin(query);
  }

  @Get('generate-code')
  generateCode(
    @Query('prefix') prefix?: string,
    @Query('length') length?: string,
  ) {
    const len = length ? Math.max(4, Math.min(12, Number(length) || 6)) : 6;
    return this.offers.generateUniqueCode(prefix || 'MUBRYX', len);
  }

  @Get(':id')
  getOne(@Param('id') id: string) {
    return this.offers.getAdminById(id);
  }

  @Get(':id/redemptions')
  redemptions(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.offers.listRedemptionsAdmin(
      id,
      page ? Number(page) : 1,
      limit ? Number(limit) : 25,
    );
  }

  @Post()
  async create(
    @CurrentUser() user: { id: string; phone?: string },
    @Body() dto: CreateOfferDto,
  ) {
    const created = await this.offers.createAdmin(dto, user.id);
    void this.audit.log({
      userId: user.id,
      userPhone: user.phone,
      action: 'OFFER_CREATED',
      resourceType: 'COUPON',
      resourceId: created.id,
      details: {
        code: created.code,
        type: created.type,
        value: created.value,
        perUserLimit: created.perUserLimit,
        totalUsageLimit: created.totalUsageLimit,
        scope: created.scope,
      },
    });
    return created;
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: { id: string; phone?: string },
    @Param('id') id: string,
    @Body() dto: UpdateOfferDto,
  ) {
    const updated = await this.offers.updateAdmin(id, dto, user.id);
    void this.audit.log({
      userId: user.id,
      userPhone: user.phone,
      action: 'OFFER_UPDATED',
      resourceType: 'COUPON',
      resourceId: updated.id,
      details: {
        code: updated.code,
        type: updated.type,
        value: updated.value,
        status: updated.status,
        version: updated.version,
      },
    });
    return updated;
  }

  @Patch(':id/status')
  async updateStatus(
    @CurrentUser() user: { id: string; phone?: string },
    @Param('id') id: string,
    @Body() dto: UpdateOfferStatusDto,
  ) {
    const updated = await this.offers.updateStatusAdmin(
      id,
      dto.status,
      user.id,
      dto.expectedVersion,
    );
    void this.audit.log({
      userId: user.id,
      userPhone: user.phone,
      action: 'OFFER_STATUS_CHANGED',
      resourceType: 'COUPON',
      resourceId: updated.id,
      details: { code: updated.code, status: updated.status },
    });
    return updated;
  }

  @Delete(':id')
  async remove(
    @CurrentUser() user: { id: string; phone?: string },
    @Param('id') id: string,
  ) {
    const result = await this.offers.deleteOrArchiveAdmin(id, user.id);
    void this.audit.log({
      userId: user.id,
      userPhone: user.phone,
      action: result.archived ? 'OFFER_ARCHIVED' : 'OFFER_DELETED',
      resourceType: 'COUPON',
      resourceId: id,
      details: { code: result.code, archived: result.archived },
    });
    return result;
  }
}
