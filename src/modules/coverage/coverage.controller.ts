import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CoverageService } from './coverage.service';
import { ServiceabilityService } from './serviceability.service';
import {
  CoverageChannel,
  RuleStatus,
  CityDirectoryStatus,
  ServiceabilityCheckInput,
} from './coverage.types';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '../../common/enums/user-role.enum';

import { Public } from '../../common/decorators/public.decorator';
@ApiTags('Coverage & Serviceability')
@Controller()
export class CoverageController {
  constructor(
    private readonly coverageService: CoverageService,
    private readonly serviceabilityService: ServiceabilityService,
  ) {}

  // ── Public Customer / App Endpoints ──────────────────────────────────────────

  @Public()
  @Get('coverage/cities')
  @ApiOperation({ summary: 'Get published operational cities' })
  async getOperationalCities(@Query('channel') channel?: CoverageChannel) {
    const all = await this.coverageService.listCities(channel || CoverageChannel.RETAIL);
    return all.filter((c) => c.isOperational);
  }

  @Public()
  @Get('coverage/lookup')
  @ApiOperation({ summary: 'Search postal localities and PINs' })
  async lookupDirectory(@Query('q') q: string) {
    return await this.coverageService.searchDirectory(q || '');
  }

  @Public()
  @Post('serviceability/check')
  @ApiOperation({ summary: 'Check authoritative serviceability for an address, point or PIN' })
  async checkServiceability(
    @Body() body: ServiceabilityCheckInput,
    @Req() req: any,
  ) {
    // If user is authenticated, attach customerId
    const customerId = body.customerId || req?.user?.id || undefined;
    return await this.serviceabilityService.checkServiceability({
      ...body,
      customerId,
    });
  }

  // ── Admin Operational Endpoints ─────────────────────────────────────────────

  @Get('admin/coverage/active')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current active policy metadata' })
  async getActivePolicy(@Query('channel') channel?: CoverageChannel) {
    return await this.coverageService.getActivePolicy(channel || CoverageChannel.RETAIL);
  }

  @Get('admin/coverage/cities')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List all directory cities with coverage stats' })
  async listAllCities(@Query('channel') channel?: CoverageChannel) {
    return await this.coverageService.listCities(channel || CoverageChannel.RETAIL);
  }

  @Get('admin/coverage/cities/:cityId/pins')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all PINs and localities for a city' })
  async getCityPins(
    @Param('cityId') cityId: string,
    @Query('channel') channel?: CoverageChannel,
  ) {
    return await this.coverageService.getCityPins(cityId, channel || CoverageChannel.RETAIL);
  }

  @Patch('admin/coverage/cities/:cityId/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Pause or resume an entire city' })
  async setCityStatus(
    @Param('cityId') cityId: string,
    @Body() body: { status: RuleStatus; channel?: CoverageChannel; reason?: string },
    @CurrentUser() user: any,
  ) {
    return await this.coverageService.setCityStatus(
      cityId,
      body.status,
      body.channel || CoverageChannel.RETAIL,
      user?.email || 'admin@mubryx.com',
      body.reason || 'Admin status change',
    );
  }

  @Patch('admin/coverage/pins/:pin/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Pause or resume a specific 6-digit PIN' })
  async setPinStatus(
    @Param('pin') pin: string,
    @Body() body: { status: RuleStatus; channel?: CoverageChannel; reason?: string },
    @CurrentUser() user: any,
  ) {
    return await this.coverageService.setPinStatus(
      pin,
      body.status,
      body.channel || CoverageChannel.RETAIL,
      user?.email || 'admin@mubryx.com',
      body.reason || 'Admin pin status change',
    );
  }

  @Post('admin/coverage/pins')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Bulk register postal directory PINs' })
  async registerPins(
    @Body()
    body: {
      cityId: string;
      pins: Array<{
        postalCode: string;
        localityLabels?: string[];
        postalDistrict?: string;
        state?: string;
      }>;
    },
  ) {
    return await this.coverageService.registerPostalPins(body.cityId, body.pins);
  }

  @Post('admin/coverage/publish')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Publish full policy revision atomically' })
  async publishPolicy(
    @Body()
    body: {
      channel: CoverageChannel;
      reason: string;
      summary?: string;
      cityRules: Array<{ cityId: string; status: RuleStatus }>;
      pinRules: Array<{ postalCode: string; cityId: string; status: RuleStatus; leadTimeHours?: number }>;
      expectedVersion?: number;
    },
    @CurrentUser() user: any,
  ) {
    return await this.coverageService.publishPolicyRevision({
      ...body,
      actorId: user?.id || 'admin',
      actorEmail: user?.email || 'admin@mubryx.com',
    });
  }

  @Post('admin/coverage/cities')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Add a new city to coverage directory and optionally avail it' })
  async addCity(
    @Body()
    body: {
      name: string;
      state: string;
      country?: string;
      centerLat?: number;
      centerLng?: number;
      status?: CityDirectoryStatus;
      autoAvail?: boolean;
      channel?: CoverageChannel;
    },
    @CurrentUser() user: any,
  ) {
    return await this.coverageService.addCity(body, user?.email || 'admin@mubryx.com');
  }

  @Delete('admin/coverage/cities/:cityId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Deactivate / remove a city from coverage' })
  async removeCity(
    @Param('cityId') cityId: string,
    @CurrentUser() user: any,
    @Query('channel') channel?: CoverageChannel,
  ) {
    return await this.coverageService.removeCity(
      cityId,
      channel || CoverageChannel.RETAIL,
      user?.email || 'admin@mubryx.com',
    );
  }

  @Post('admin/coverage/pins/avail')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Add and immediately avail a PIN code for customers' })
  async addAndAvailPin(
    @Body()
    body: {
      postalCode: string;
      cityId: string;
      localityLabels?: string[];
      postalDistrict?: string;
      state?: string;
      channel?: CoverageChannel;
      leadTimeHours?: number;
      availImmediately?: boolean;
    },
    @CurrentUser() user: any,
  ) {
    return await this.coverageService.addAndAvailPin(body, user?.email || 'admin@mubryx.com');
  }

  @Delete('admin/coverage/pins/:pin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove a PIN rule from published coverage policy' })
  async removePinRule(
    @Param('pin') pin: string,
    @CurrentUser() user: any,
    @Query('channel') channel?: CoverageChannel,
  ) {
    return await this.coverageService.deletePinRule(
      pin,
      channel || CoverageChannel.RETAIL,
      user?.email || 'admin@mubryx.com',
    );
  }

  @Get('admin/coverage/geocode')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Geocode address / PIN with Map API for coverage onboarding' })
  async geocodeLocation(@Query('query') query: string) {
    return await this.coverageService.geocodeLocation(query);
  }
}
