import { Injectable, Logger, ForbiddenException } from '@nestjs/common';
import {
  AuthenticatedSocket,
  AuthenticatedUser,
} from '../interfaces/realtime.interface';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { UserRole } from '../../generated/prisma/client';
import {
  canPublishTechnicianLocation,
  resolveBookingAccess,
} from '../../common/security/booking-access';

@Injectable()
export class SocketRoomManagerService {
  private readonly logger = new Logger(SocketRoomManagerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  // ─── Room Naming Conventions ────────────────────────────────────────────────

  getUserRoom(userId: string): string {
    return `user:${userId}`;
  }

  getCustomerRoom(customerId: string): string {
    return `customer:${customerId}`;
  }

  getTechnicianRoom(technicianId: string): string {
    return `technician:${technicianId}`;
  }

  getAdminRoom(adminId: string): string {
    return `admin:${adminId}`;
  }

  getRoleRoom(role: UserRole): string {
    return `role:${role}`;
  }

  getBookingRoom(bookingId: string): string {
    return `booking:${bookingId}`;
  }

  getB2bOrgAllRoom(organizationId: string): string {
    return `b2b:org:${organizationId}:all`;
  }

  getB2bOrgAdminRoom(organizationId: string): string {
    return `b2b:org:${organizationId}:admin`;
  }

  getB2bWorkOrderAllRoom(organizationId: string): string {
    return `b2b:org:${organizationId}:wo:all`;
  }

  getB2bBranchWorkOrderRoom(organizationId: string, branchId: string): string {
    return `b2b:org:${organizationId}:branch:${branchId}:wo`;
  }

  getB2bBillingAllRoom(organizationId: string): string {
    return `b2b:org:${organizationId}:billing:all`;
  }

  getB2bBranchBillingRoom(organizationId: string, branchId: string): string {
    return `b2b:org:${organizationId}:branch:${branchId}:billing`;
  }

  getB2bMemberRoom(memberId: string): string {
    return `b2b:member:${memberId}`;
  }

  getB2bSessionRoom(sessionId: string): string {
    return `b2b:session:${sessionId}`;
  }

  // ─── Room Management Logic ─────────────────────────────────────────────────

  /**
   * Joins default authorized rooms upon socket connection based on authenticated user identity.
   */
  async joinDefaultRooms(socket: AuthenticatedSocket): Promise<void> {
    if (socket.data.b2bActor && !socket.data.user) {
      await this.joinDefaultB2bRooms(socket);
      return;
    }

    const user = socket.data.user;
    if (!user) {
      this.logger.warn(
        `Cannot join default rooms for socket ${socket.id}: Unauthenticated`,
      );
      return;
    }

    const userRoles: UserRole[] =
      Array.isArray(user.roles) && user.roles.length > 0
        ? user.roles
        : [user.role];

    const appTypeRaw = (
      socket.handshake.query?.appType ||
      (socket.handshake.auth as any)?.appType ||
      ''
    ).toString().toUpperCase();

    const isExplicitCustomer = appTypeRaw === 'CUSTOMER';
    const isExplicitTechnician = appTypeRaw === 'TECHNICIAN';
    const isExplicitD2c = appTypeRaw === 'D2C' || appTypeRaw === 'D2C_TECHNICIAN';

    const roomsToJoin: string[] = [this.getUserRoom(user.userId)];
    // Session room lets logout/revocation disconnect exactly this device's sockets.
    if (user.sessionId) {
      roomsToJoin.push(`session:${user.sessionId}`);
    }

    // 1. Customer application socket scoping
    if (isExplicitCustomer || (!isExplicitTechnician && !isExplicitD2c && userRoles.includes(UserRole.CUSTOMER))) {
      roomsToJoin.push(this.getCustomerRoom(user.userId));
      roomsToJoin.push(this.getRoleRoom(UserRole.CUSTOMER));
    }

    // 2. Regular Technician application socket scoping (strictly exclude if client is Customer or D2C app)
    if (!isExplicitCustomer && !isExplicitD2c && userRoles.includes(UserRole.TECHNICIAN)) {
      roomsToJoin.push(this.getRoleRoom(UserRole.TECHNICIAN));
      roomsToJoin.push(this.getTechnicianRoom(user.userId));
      try {
        let profileId: string | null = null;
        const techCacheKey = `auth:socket:tech_profile:${user.userId}`;
        if (this.redisService?.isReady()) {
          profileId = await this.redisService.get(techCacheKey);
        }

        if (!profileId) {
          const profile = await this.prisma.technicianProfile.findUnique({
            where: { userId: user.userId },
            select: { id: true },
          });
          if (profile?.id) {
            profileId = profile.id;
            if (this.redisService?.isReady()) {
              await this.redisService.set(techCacheKey, profileId, 120);
            }
          }
        }

        if (profileId) {
          roomsToJoin.push(this.getTechnicianRoom(profileId));
        }
      } catch (err) {
        this.logger.warn(
          `Failed to fetch technicianProfile.id for room joining: ${err}`,
        );
      }
    }

    // 3. D2C Technician application socket scoping (strictly isolated to D2C rooms)
    if (isExplicitD2c || (!isExplicitCustomer && !isExplicitTechnician && userRoles.includes(UserRole.D2C_TECHNICIAN))) {
      roomsToJoin.push(`d2c:user:${user.userId}`);
      try {
        let d2cProfileId: string | null = null;
        const d2cCacheKey = `auth:socket:d2c_profile:${user.userId}`;
        if (this.redisService?.isReady()) {
          d2cProfileId = await this.redisService.get(d2cCacheKey);
        }

        if (!d2cProfileId) {
          const d2cProfile = await this.prisma.d2cTechnicianProfile.findUnique({
            where: { userId: user.userId },
            select: { id: true },
          });
          if (d2cProfile?.id) {
            d2cProfileId = d2cProfile.id;
            if (this.redisService?.isReady()) {
              await this.redisService.set(d2cCacheKey, d2cProfileId, 120);
            }
          }
        }

        if (d2cProfileId) {
          roomsToJoin.push(`d2c:technician:${d2cProfileId}`);
        }
      } catch (err) {
        this.logger.warn(
          `Failed to fetch d2cTechnicianProfile.id for room joining: ${err}`,
        );
      }
    }

    // 4. Admin socket scoping
    if (!isExplicitCustomer && !isExplicitTechnician && (userRoles.includes(UserRole.ADMIN) || userRoles.includes(UserRole.SUPER_ADMIN))) {
      roomsToJoin.push(this.getAdminRoom(user.userId));
      roomsToJoin.push(this.getRoleRoom(UserRole.ADMIN));
      if (userRoles.includes(UserRole.SUPER_ADMIN)) {
        roomsToJoin.push(this.getRoleRoom(UserRole.SUPER_ADMIN));
      }
      roomsToJoin.push('d2c:admin');
    }

    await socket.join(roomsToJoin);
    this.logger.log(
      `[RoomManager] Socket ${socket.id} (User=${user.userId}, appType=${appTypeRaw || 'AUTO'}) joined scoped rooms: [${roomsToJoin.join(', ')}]`,
    );
  }

  async joinDefaultB2bRooms(socket: AuthenticatedSocket): Promise<void> {
    const actor = socket.data.b2bActor;
    if (!actor) return;

    const rooms: string[] = [
      this.getB2bSessionRoom(actor.sessionId),
      this.getB2bMemberRoom(actor.memberId),
      this.getB2bOrgAllRoom(actor.organizationId),
    ];

    if (actor.isOwner || actor.roles.includes('ADMIN')) {
      rooms.push(this.getB2bOrgAdminRoom(actor.organizationId));
    }

    if (actor.isOwner) {
      rooms.push(this.getB2bWorkOrderAllRoom(actor.organizationId));
      rooms.push(this.getB2bBillingAllRoom(actor.organizationId));
    } else {
      // Match REST authorization (seesBranchWide): only ADMIN & Owner see all branch WOs.
      // COORDINATOR receives updates solely for their own requests via b2b:member:<id>.
      if (actor.roles.includes('ADMIN')) {
        for (const branchId of actor.branchIds) {
          rooms.push(this.getB2bBranchWorkOrderRoom(actor.organizationId, branchId));
        }
      }
      if (
        actor.roles.includes('ADMIN') ||
        actor.roles.includes('BILLING_CONTACT')
      ) {
        for (const branchId of actor.branchIds) {
          rooms.push(this.getB2bBranchBillingRoom(actor.organizationId, branchId));
        }
      }
    }

    await socket.join(rooms);
    this.logger.log(
      `[RoomManager] Socket ${socket.id} (B2B Member=${actor.memberId}, Org=${actor.organizationId}) joined scoped B2B rooms: [${rooms.join(', ')}]`,
    );
  }

  /**
   * Authorizes and joins a specific booking room.
   */
  async authorizeAndJoinBookingRoom(
    socket: AuthenticatedSocket,
    bookingId: string,
  ): Promise<boolean> {
    const user = socket.data.user;
    if (!user) return false;

    const isAuthorized = await this.canAccessBooking(user, bookingId);
    if (!isAuthorized) {
      this.logger.warn(
        `[RoomManager] User ${user.userId} forbidden from joining booking room ${bookingId}`,
      );
      return false;
    }

    const roomName = this.getBookingRoom(bookingId);
    await socket.join(roomName);
    this.logger.log(
      `[RoomManager] Socket ${socket.id} (User=${user.userId}) joined booking room: ${roomName}`,
    );
    return true;
  }

  /**
   * Leaves a specific booking room.
   */
  async leaveBookingRoom(
    socket: AuthenticatedSocket,
    bookingId: string,
  ): Promise<void> {
    const roomName = this.getBookingRoom(bookingId);
    await socket.leave(roomName);
    this.logger.log(
      `[RoomManager] Socket ${socket.id} left booking room: ${roomName}`,
    );
  }

  /**
   * Server-side authorization check for booking access.
   */
  async canAccessBooking(
    user: AuthenticatedUser,
    bookingId: string,
  ): Promise<boolean> {
    // Admin, owning customer, or a technician ASSIGNED to the booking/an item.
    // Technicians who only hold a dispatch offer are NOT allowed in the room:
    // offers reach them through their personal technician/user rooms.
    const access = await resolveBookingAccess(this.prisma, user as any, bookingId);
    return access !== null;
  }

  async getTechnicianProfileId(userId: string): Promise<string | null> {
    const cacheKey = `auth:socket:tech_profile:${userId}`;
    if (this.redisService?.isReady()) {
      const cached = await this.redisService.get(cacheKey);
      if (cached) return cached;
    }
    const profile = await this.prisma.technicianProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (profile?.id && this.redisService?.isReady()) {
      await this.redisService.set(cacheKey, profile.id, 120);
    }
    return profile?.id ?? null;
  }

  /**
   * Live-location publishing: only the assigned technician, only while the job
   * is active. Cached briefly because GPS updates arrive every few seconds.
   */
  async canPublishLocation(
    user: AuthenticatedUser,
    bookingId: string,
  ): Promise<boolean> {
    const cacheKey = `auth:socket:loc:${user.userId}:${bookingId}`;
    if (this.redisService?.isReady()) {
      const cached = await this.redisService.get(cacheKey);
      if (cached === '1') return true;
      if (cached === '0') return false;
    }
    const allowed = await canPublishTechnicianLocation(this.prisma, user.userId, bookingId);
    if (this.redisService?.isReady()) {
      await this.redisService.set(cacheKey, allowed ? '1' : '0', 15);
    }
    return allowed;
  }
}
