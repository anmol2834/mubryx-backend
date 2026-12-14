import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { B2bActor, B2bRoute, CurrentB2bActor } from '../b2b.decorators';
import { B2bConfig } from '../b2b.config';
import { B2B_SESSION_COOKIE } from '../b2b.constants';
import { readCookie, serializeCookie } from '../b2b-crypto.util';
import { B2bAuthService } from '../services/b2b-auth.service';
import { B2bSessionService } from '../services/b2b-session.service';
import { B2bRosterService } from '../services/b2b-roster.service';
import { B2bRecoveryService } from '../services/b2b-recovery.service';
import {
  B2bActivateDto,
  B2bLoginDto,
  B2bMemberChallengeDto,
  B2bRecoveryRequestDto,
  B2bVerifyDto,
} from '../dto/b2b-auth.dto';

/** Real client IP: X-Real-IP from our own Nginx (Cloudflare-verified), else socket. */
export function clientIp(req: any): string {
  const socketIp: string = req.ip || req.socket?.remoteAddress || '';
  const isLoopback = /^(::1|127\.|::ffff:127\.)/.test(socketIp);
  const forwarded = req.headers?.['x-real-ip'];
  return isLoopback && typeof forwarded === 'string' && forwarded
    ? forwarded
    : socketIp;
}

function meta(req: any) {
  return { ip: clientIp(req), userAgent: req.headers?.['user-agent'] };
}

/**
 * Business-web sign-in. Session-less B2B routes (origin-checked by the global
 * B2bAccessGuard); raw response bodies per the business-web contract.
 */
@B2bRoute({ session: false })
@Controller('b2b/auth')
export class B2bAuthController {
  constructor(
    private readonly auth: B2bAuthService,
    private readonly sessions: B2bSessionService,
    private readonly roster: B2bRosterService,
    private readonly recovery: B2bRecoveryService,
    private readonly config: B2bConfig,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  /**
   * Current session snapshot (cookie-authenticated). The portal calls this on
   * load to replace any client-persisted identity with the server's view; a
   * 401 here means the browser must return to sign-in.
   */
  @B2bRoute({ session: true })
  @Get('session')
  session(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.getSessionSnapshot(actor);
  }

  /** Public "can't sign in" request. Always a generic receipt (no enumeration). */
  @Post('recovery-request')
  @HttpCode(HttpStatus.ACCEPTED)
  recoveryRequest(@Body() body: B2bRecoveryRequestDto, @Req() req: any) {
    return this.recovery.submit(body, meta(req));
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() body: B2bLoginDto, @Req() req: any) {
    return this.auth.login(body, meta(req));
  }

  @Post('member-challenge')
  @HttpCode(HttpStatus.OK)
  memberChallenge(@Body() body: B2bMemberChallengeDto, @Req() req: any) {
    return this.auth.requestMemberOtp(body, meta(req));
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  async verify(
    @Body() body: B2bVerifyDto,
    @Req() req: any,
    @Res({ passthrough: true }) reply: any,
  ) {
    const result = await this.auth.verifyMemberOtp(body, meta(req));
    reply.header(
      'Set-Cookie',
      serializeCookie(B2B_SESSION_COOKIE, result.cookieToken, {
        maxAgeSeconds: result.cookieMaxAgeSeconds,
        path: this.config.cookiePath,
        secure: this.config.cookieSecure,
      }),
    );
    return result.body;
  }

  /** Idempotent. Clears only the B2B cookie (path-scoped); retail/admin sessions are untouched. */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: any, @Res({ passthrough: true }) reply: any) {
    const revokedSessionId = await this.sessions.revokeByToken(
      readCookie(req.headers?.cookie, B2B_SESSION_COOKIE),
    );
    if (revokedSessionId) {
      this.realtime?.disconnectB2bSessions?.([revokedSessionId]);
    }
    reply.header(
      'Set-Cookie',
      serializeCookie(B2B_SESSION_COOKIE, '', {
        maxAgeSeconds: 0,
        path: this.config.cookiePath,
        secure: this.config.cookieSecure,
      }),
    );
    return { loggedOut: true };
  }

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  activate(@Body() body: B2bActivateDto, @Req() req: any) {
    return this.auth.activate(body, meta(req));
  }
}
