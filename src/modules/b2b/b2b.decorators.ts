import {
  createParamDecorator,
  ExecutionContext,
  SetMetadata,
  applyDecorators,
} from '@nestjs/common';
import { RAW_RESPONSE_KEY } from '../../common/decorators/raw-response.decorator';

/**
 * Marks a controller/handler as part of the B2B surface. The global
 * JwtAuthGuard and RolesGuard skip these routes ONLY because the global
 * B2bAccessGuard (registered after them in AppModule) takes over: it enforces
 * the exact business-web origin and, unless `session: false`, a live B2B
 * session. B2B routes are never authenticated by a consumer/admin JWT, and a
 * B2B session can never satisfy a platform-admin route.
 */
export const B2B_ROUTE_KEY = 'b2b:route';

export interface B2bRouteOptions {
  /** false only for the credential/OTP/activation/logout endpoints. */
  session: boolean;
}

/** Business-web route returning the raw DTO (no { success, data } envelope). */
export const B2bRoute = (opts: B2bRouteOptions) =>
  applyDecorators(
    SetMetadata(B2B_ROUTE_KEY, opts),
    SetMetadata(RAW_RESPONSE_KEY, true),
  );

export interface B2bActor {
  sessionId: string;
  organizationId: string;
  memberId: string;
  isOwner: boolean;
  roles: string[];
  /** Live, active branch grants (resolved from PostgreSQL on this request). */
  branchIds: string[];
}

export const CurrentB2bActor = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): B2bActor =>
    ctx.switchToHttp().getRequest().b2bActor,
);
