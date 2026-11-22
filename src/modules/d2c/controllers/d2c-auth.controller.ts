import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { D2cAuthService } from '../services/d2c-auth.service';
import {
  D2cRefreshTokenDto,
  D2cRequestOtpDto,
  D2cVerifyOtpDto,
} from '../dto/d2c-auth.dto';

import { Public } from '../../../common/decorators/public.decorator';
@ApiTags('D2C Field Engineering — Auth')
@Public()
@Controller('d2c/auth')
export class D2cAuthController {
  constructor(private readonly d2cAuthService: D2cAuthService) {}

  @Post('request-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Request 6-digit OTP for D2C Field Technician mobile authentication',
  })
  @ApiResponse({ status: 200, description: 'OTP dispatched successfully' })
  async requestOtp(@Body() dto: D2cRequestOtpDto) {
    return this.d2cAuthService.requestOtp(dto);
  }

  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Verify 6-digit OTP, provision isolated D2cTechnicianProfile, and return JWT tokens',
  })
  @ApiResponse({
    status: 200,
    description: 'Technician authenticated successfully',
  })
  async verifyOtp(
    @Body() dto: D2cVerifyOtpDto,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.d2cAuthService.verifyOtp(dto, userAgent);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate and refresh D2C technician authentication tokens' })
  @ApiResponse({ status: 200, description: 'Tokens rotated successfully' })
  async refresh(
    @Body() body: D2cRefreshTokenDto,
    @Headers('authorization') authHeader: string,
    @Headers('user-agent') userAgent: string,
  ) {
    let token = body?.token || body?.refreshToken;
    if (!token && authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
    if (!token) {
      throw new UnauthorizedException('Refresh token is required');
    }
    return this.d2cAuthService.refreshTokens(token, userAgent);
  }
}
