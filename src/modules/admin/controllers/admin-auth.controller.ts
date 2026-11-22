import {
  Controller,
  Post,
  Get,
  Body,
  UseGuards,
  Req,
  HttpCode,
  HttpStatus,
  Headers,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { FastifyRequest } from 'fastify';
import { AdminAuthService } from '../services/admin-auth.service';
import { AdminRequestOtpDto, AdminVerifyOtpDto } from '../dto/admin-auth.dto';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '../../../common/enums/user-role.enum';
import { Public } from '../../../common/decorators/public.decorator';

function getIpAndAgent(req: FastifyRequest) {
  const ip =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    '127.0.0.1';
  const userAgent = req.headers['user-agent'] || 'Unknown';
  return { ip, userAgent };
}

@ApiTags('Admin Auth')
@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly adminAuthService: AdminAuthService) {}

  @Public()
  @Post('request-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request OTP for Admin Portal Access' })
  async requestOtp(@Body() dto: AdminRequestOtpDto, @Req() req: FastifyRequest) {
    const { ip, userAgent } = getIpAndAgent(req);
    return this.adminAuthService.requestOtp(dto, ip, userAgent);
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify OTP and authenticate Administrator' })
  async verifyOtp(@Body() dto: AdminVerifyOtpDto, @Req() req: FastifyRequest) {
    const { ip, userAgent } = getIpAndAgent(req);
    return this.adminAuthService.verifyOtp(dto, ip, userAgent);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Get('me')
  @ApiOperation({ summary: 'Get current authenticated Administrator profile & permissions' })
  async getMe(@CurrentUser() user: any) {
    const userId = user?.userId || user?.sub || user?.id;
    return this.adminAuthService.getMe(userId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke Administrator session' })
  async logout(
    @CurrentUser() user: any,
    @Body() body: { refreshToken?: string } | undefined,
    @Headers('x-refresh-token') refreshHeader: string,
    @Req() req: FastifyRequest,
  ) {
    const userId = user?.userId || user?.sub || user?.id;
    const token = body?.refreshToken || refreshHeader;
    const { ip, userAgent } = getIpAndAgent(req);
    return this.adminAuthService.logout(userId, token, ip, userAgent, user?.sessionId);
  }
}
