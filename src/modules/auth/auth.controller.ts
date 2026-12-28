import {
  Controller,
  Post,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { Public } from '../../common/decorators/public.decorator';
import {
  SendCustomerOtpDto,
  VerifyCustomerOtpDto,
} from './dto/customer-auth.dto';

// OTP login, refresh and logout must be reachable without an access token.
@Public()
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('send-otp')
  @HttpCode(HttpStatus.OK)
  async sendOtp(@Body() dto: SendCustomerOtpDto) {
    return this.authService.sendOtp(dto);
  }

  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(
    @Body() dto: VerifyCustomerOtpDto,
    @Headers('user-agent') userAgent: string,
  ) {
    return this.authService.verifyOtp(dto, userAgent);
  }

  @Post('refresh')
  async refresh(
    @Body() body: { token?: string; refreshToken?: string } | undefined,
    @Headers('authorization') authHeader: string,
    @Headers('user-agent') userAgent: string,
  ) {
    let token = body?.token || body?.refreshToken;
    if (!token && authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }

    if (!token) {
      throw new UnauthorizedException('Refresh token not provided');
    }

    return this.authService.refreshTokens(token, userAgent);
  }

  /**
   * Ends the caller's session. Accepts the refresh token (body / x-refresh-token)
   * and/or the access token (Authorization: Bearer) — the mobile apps send only
   * the access token, so its sessionId is what gets revoked.
   */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Body() body: { refreshToken?: string; token?: string } | undefined,
    @Headers('x-refresh-token') refreshHeader: string,
    @Headers('authorization') authHeader: string,
  ) {
    const refreshToken = body?.refreshToken || body?.token || refreshHeader;
    const accessToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    await this.authService.logout(refreshToken, accessToken);
    return { message: 'Logged out successfully' };
  }
}
