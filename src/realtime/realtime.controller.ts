import { Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { SOCKET_TICKET_TYPE } from '../common/security/session-validation';

export const SOCKET_TICKET_TTL_SECONDS = 120;

@ApiTags('Realtime')
@ApiBearerAuth()
@Controller('realtime')
export class RealtimeController {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Issues a short-lived (2 min) Socket.IO handshake ticket bound to the
   * caller's session. Used by browser clients whose access token lives in an
   * httpOnly cookie (admin console): the Next.js server exchanges the cookie
   * for a ticket, the browser connects with it. Logout revokes the session,
   * which invalidates every ticket minted from it.
   */
  @Post('ticket')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Issue a short-lived Socket.IO handshake ticket' })
  issueTicket(@CurrentUser() user: any) {
    const token = this.jwtService.sign(
      {
        sub: user.userId || user.id || user.sub,
        role: user.role,
        roles: user.roles,
        sessionId: user.sessionId,
        typ: SOCKET_TICKET_TYPE,
      },
      {
        secret: this.configService.get<string>('jwt.accessSecret'),
        expiresIn: SOCKET_TICKET_TTL_SECONDS,
      },
    );
    return { token, expiresIn: SOCKET_TICKET_TTL_SECONDS };
  }
}
