import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { Server } from 'socket.io';
import { SocketRoomManagerService } from './socket-room-manager.service';
import { RealtimeEventDto } from '../dto/realtime-event.dto';
import {
  RealtimeEventName,
  REALTIME_EVENTS,
} from '../constants/realtime-events.constant';
import {
  BookingEventPayload,
  NotificationPayload,
  TechnicianLocationPayload,
} from '../interfaces/realtime.interface';
import { UserRole } from '../../generated/prisma/client';

@Injectable()
export class RealtimeService {
  private readonly logger = new Logger(RealtimeService.name);
  private server: Server | null = null;

  constructor(
    private readonly roomManager: SocketRoomManagerService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  /**
   * Called by RealtimeGateway on initialization to register the active Socket.IO server.
   */
  setServer(server: Server): void {
    this.server = server;
    this.logger.log('Socket.IO server instance attached to RealtimeService');
  }

  getServer(): Server | null {
    return this.server;
  }

  // ─── Direct Emission Methods ────────────────────────────────────────────────

  /**
   * Emits an event to a specific user across all their connected devices.
   */
  emitToUser(userId: string, event: RealtimeEventName, data: any): void {
    this.emitToRooms([this.roomManager.getUserRoom(userId)], event, data);
  }

  /**
   * Emits an event to a specific customer (single packet per socket).
   */
  emitToCustomer(
    customerId: string,
    event: RealtimeEventName,
    data: any,
  ): void {
    this.emitToRooms(
      [
        this.roomManager.getCustomerRoom(customerId),
        this.roomManager.getUserRoom(customerId),
      ],
      event,
      data,
    );
  }

  /**
   * Emits an event to a technician, addressed by user id OR profile id.
   * Uses ONLY `technician:*` rooms, which only technician-app sockets join.
   * (Never `user:<id>`: a person who is both customer and technician would
   * otherwise get job offers inside the customer app.)
   */
  emitToTechnician(
    technicianId: string,
    event: RealtimeEventName,
    data: any,
  ): void {
    this.emitToRooms([this.roomManager.getTechnicianRoom(technicianId)], event, data);
  }

  /**
   * Emits an event to a specific admin.
   */
  emitToAdmin(adminId: string, event: RealtimeEventName, data: any): void {
    this.emitToRooms([this.roomManager.getAdminRoom(adminId)], event, data);
  }

  /**
   * Broadcasts an event to all connected administrators (one packet per socket).
   */
  emitToAdmins(event: RealtimeEventName, data: any): void {
    this.emitToRooms(
      [
        this.roomManager.getRoleRoom(UserRole.ADMIN),
        this.roomManager.getRoleRoom(UserRole.SUPER_ADMIN),
      ],
      event,
      data,
    );
  }

  /**
   * Emits an event to a specific role channel (e.g., TECHNICIAN).
   */
  emitToRole(role: UserRole, event: RealtimeEventName, data: any): void {
    this.emitToRooms([this.roomManager.getRoleRoom(role)], event, data);
  }

  /**
   * Emits an event to all participants of a specific booking.
   */
  emitToBooking(bookingId: string, event: RealtimeEventName, data: any): void {
    this.emitToRooms([this.roomManager.getBookingRoom(bookingId)], event, data);
  }

  // ─── Domain Workflow Emission Helpers ────────────────────────────────────────

  /** Per-booking delivery chain: events of one booking always arrive in order. */
  private readonly bookingChains = new Map<string, Promise<void>>();
  private readonly techUserIdCache = new Map<string, { userId: string | null; at: number }>();

  /**
   * Emits booking lifecycle events to customer, assigned technician, booking
   * room and admins.
   *
   * Delivery guarantees ("invalidate -> notify", in order):
   *  1. Every REST cache that could serve this booking stale is dropped BEFORE
   *     the event goes out, so a client that refetches on the event always
   *     reads fresh data (no pull-to-refresh needed).
   *  2. The technician is reached through BOTH their profile room and their
   *     user room (resolved server-side), so a missed profile-room join on
   *     connect can no longer swallow an update.
   *  3. Events of the same booking are serialised, never reordered.
   *  4. One emit to the combined room list -> one packet per socket.
   */
  emitBookingEvent(
    bookingId: string,
    event: RealtimeEventName,
    payload: BookingEventPayload,
  ): void {
    // Envelope (eventId/timestamp) is fixed at call time, not delivery time.
    let envelope: RealtimeEventDto<BookingEventPayload>;
    try {
      envelope = RealtimeEventDto.create(event, payload);
    } catch (err: any) {
      this.logger.error(`[RealtimeService] Bad booking event payload '${event}'`, err?.stack);
      return;
    }

    const previous = this.bookingChains.get(bookingId) || Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.deliverBookingEvent(bookingId, event, payload, envelope));
    this.bookingChains.set(bookingId, next);
    void next.finally(() => {
      if (this.bookingChains.get(bookingId) === next) {
        this.bookingChains.delete(bookingId);
      }
    });
  }

  private async deliverBookingEvent(
    bookingId: string,
    event: RealtimeEventName,
    payload: BookingEventPayload,
    envelope: RealtimeEventDto<BookingEventPayload>,
  ): Promise<void> {
    try {
      const rooms = new Set<string>();
      rooms.add(this.roomManager.getBookingRoom(bookingId));

      if (payload.customerId) {
        rooms.add(this.roomManager.getCustomerRoom(payload.customerId));
        rooms.add(this.roomManager.getUserRoom(payload.customerId));
      }

      const technicianProfileId = payload.technicianId || null;
      let technicianUserId: string | null = (payload as any).technicianUserId || null;
      if (technicianProfileId) {
        rooms.add(this.roomManager.getTechnicianRoom(technicianProfileId));
        if (!technicianUserId) {
          technicianUserId = await this.resolveTechnicianUserId(technicianProfileId);
        }
      }
      if (technicianUserId) {
        // technician:<userId> (joined only by the technician app), not user:<id>.
        rooms.add(this.roomManager.getTechnicianRoom(technicianUserId));
      }

      rooms.add(this.roomManager.getRoleRoom(UserRole.ADMIN));
      rooms.add(this.roomManager.getRoleRoom(UserRole.SUPER_ADMIN));

      await this.invalidateBookingCaches(bookingId, event, payload.customerId);

      this.emitToRooms(Array.from(rooms), event, envelope);

      this.logger.log(
        `[RealtimeService] Emitted booking event '${event}' for bookingId=${bookingId} (Number=${payload.bookingNumber}) to rooms: [${Array.from(rooms).join(', ')}]`,
      );
    } catch (err: any) {
      this.logger.error(
        `[RealtimeService] Failed to emit booking event '${event}' for bookingId=${bookingId}`,
        err?.stack,
      );
    }
  }

  private async resolveTechnicianUserId(profileId: string): Promise<string | null> {
    const cached = this.techUserIdCache.get(profileId);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.userId;
    if (!this.prisma) return null;
    try {
      const profile = await this.prisma.technicianProfile.findUnique({
        where: { id: profileId },
        select: { userId: true },
      });
      const userId = profile?.userId || null;
      this.techUserIdCache.set(profileId, { userId, at: Date.now() });
      if (this.techUserIdCache.size > 5000) {
        const oldest = this.techUserIdCache.keys().next().value;
        if (oldest) this.techUserIdCache.delete(oldest);
      }
      return userId;
    } catch {
      return null;
    }
  }

  /** Events that change which technicians can still see an open request. */
  private static readonly AVAILABILITY_EVENTS = new Set<string>([
    REALTIME_EVENTS.BOOKING.CREATED,
    REALTIME_EVENTS.BOOKING.ASSIGNED,
    REALTIME_EVENTS.BOOKING.ACCEPTED,
    REALTIME_EVENTS.BOOKING.CANCELLED,
    REALTIME_EVENTS.BOOKING.FAILED,
  ]);

  private async invalidateBookingCaches(
    bookingId: string,
    event: string,
    customerId?: string | null,
  ): Promise<void> {
    if (!this.redis?.isReady()) return;
    const work: Promise<unknown>[] = [
      this.redis.del(
        `booking:tech-detail:${bookingId}`,
        `cache:admin:booking:${bookingId}`,
        'cache:admin:live-ops',
        'cache:admin:dashboard:operations-overview',
        'cache:admin:dashboard:stats',
      ),
      this.redis.delByPattern('cache:admin:bookings:*'),
    ];
    if (customerId) {
      work.push(this.redis.delByPattern(`booking:customer:${customerId}:*`));
    }
    if (RealtimeService.AVAILABILITY_EVENTS.has(event)) {
      work.push(this.redis.delByPattern('nearby:*'));
    }
    // Never let a slow cache hold a realtime event back; clear the timer cleanly when work finishes.
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(work),
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(resolve, 600);
          timeoutHandle.unref?.();
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /**
   * Emits real-time notification payload to a targeted user.
   */
  emitNotification(userId: string, notification: NotificationPayload): void {
    try {
      const envelope = RealtimeEventDto.create(
        REALTIME_EVENTS.NOTIFICATION.CREATED,
        notification,
      );
      this.emitToUser(userId, REALTIME_EVENTS.NOTIFICATION.CREATED, envelope);
      this.logger.log(
        `[RealtimeService] Emitted notification to userId=${userId}`,
      );
    } catch (err: any) {
      this.logger.error(
        `[RealtimeService] Failed to emit notification to userId=${userId}`,
        err?.stack,
      );
    }
  }

  /**
   * Emits technician live location update to authorized participants of a booking.
   */
  emitTechnicianLocation(payload: TechnicianLocationPayload): void {
    try {
      const envelope = RealtimeEventDto.create(
        REALTIME_EVENTS.TECHNICIAN.LOCATION_UPDATED,
        payload,
      );
      // Volatile: a GPS fix is worthless once superseded, so it is dropped
      // instead of being buffered/replayed after a reconnect.
      if (!this.server) return;
      this.server
        .to([
          this.roomManager.getBookingRoom(payload.bookingId),
          this.roomManager.getRoleRoom(UserRole.ADMIN),
          this.roomManager.getRoleRoom(UserRole.SUPER_ADMIN),
        ])
        .volatile.emit(REALTIME_EVENTS.TECHNICIAN.LOCATION_UPDATED, envelope);
    } catch (err: any) {
      this.logger.error(
        `[RealtimeService] Failed to emit technician location for bookingId=${payload.bookingId}`,
        err?.stack,
      );
    }
  }

  // ─── D2C Domain Emission Helpers ──────────────────────────────────────────

  /**
   * Emits an event specifically to a D2C technician's isolated rooms (technician ID and user ID).
   */
  emitToD2cTechnician<T = any>(
    technicianId: string,
    event: string,
    data: T,
    userId?: string,
  ): void {
    const rooms = [`d2c:technician:${technicianId}`];
    if (userId) {
      rooms.push(`d2c:user:${userId}`);
    }
    this.emitToRooms(rooms, event, data);
  }

  /**
   * Emits an event to all operations staff in the D2C admin channel.
   */
  emitToD2cAdmins<T = any>(event: string, data: T): void {
    const rooms = [
      'd2c:admin',
      this.roomManager.getRoleRoom(UserRole.ADMIN),
      this.roomManager.getRoleRoom(UserRole.SUPER_ADMIN),
    ];
    this.emitToRooms(rooms, event, data);
  }

  // ─── Internal Transport Execution ──────────────────────────────────────────

  public emitToRooms(
    rooms: string | string[],
    event: string,
    data: any,
  ): void {
    if (!this.server) {
      this.logger.warn(
        `[RealtimeService] Cannot emit event '${event}': Socket.IO server not initialized`,
      );
      return;
    }

    try {
      const envelope =
        data instanceof RealtimeEventDto
          ? data
          : RealtimeEventDto.create(event, data);
      this.server.to(rooms).emit(event, envelope);
    } catch (err: any) {
      this.logger.error(
        `[RealtimeService] Error emitting event '${event}'`,
        err?.stack,
      );
    }
  }

  public emitToRoom(room: string, event: string, data: any): void {
    this.emitToRooms(room, event, data);
  }

  // ─── Access Control Helpers ────────────────────────────────────────────────

  /**
   * Force-disconnects every socket that authenticated with one of these
   * sessions (logout / revocation). Works across instances when a Socket.IO
   * adapter is configured; otherwise affects this instance.
   */
  public disconnectSessions(sessionIds: string[]): void {
    if (!this.server || sessionIds.length === 0) return;
    const rooms = sessionIds.map((id) => `session:${id}`);
    this.server.in(rooms).disconnectSockets(true);
  }

  public disconnectB2bSessions(sessionIds: string[]): void {
    if (!this.server || sessionIds.length === 0) return;
    const rooms = sessionIds.map((id) => `b2b:session:${id}`);
    this.server.in(rooms).disconnectSockets(true);
  }

  public disconnectB2bMembers(memberIds: string[]): void {
    if (!this.server || memberIds.length === 0) return;
    const rooms = memberIds.map((id) => `b2b:member:${id}`);
    this.server.in(rooms).disconnectSockets(true);
  }

  public disconnectB2bOrganization(organizationId: string): void {
    if (!this.server || !organizationId) return;
    this.server.in(`b2b:org:${organizationId}:all`).disconnectSockets(true);
  }

  public emitB2bWorkOrderToPortal(params: {
    organizationId: string;
    branchId: string;
    requesterMemberId?: string | null;
    event?: string;
    data: Record<string, unknown>;
  }): void {
    const rooms = new Set<string>([
      `b2b:org:${params.organizationId}:wo:all`,
      `b2b:org:${params.organizationId}:branch:${params.branchId}:wo`,
    ]);
    if (params.requesterMemberId) {
      rooms.add(`b2b:member:${params.requesterMemberId}`);
    }
    this.emitToRooms(Array.from(rooms), params.event ?? 'b2b:work-order', params.data);
  }

  public emitB2bInvoiceToPortal(params: {
    organizationId: string;
    branchId: string;
    event?: string;
    data: Record<string, unknown>;
  }): void {
    const rooms = [
      `b2b:org:${params.organizationId}:billing:all`,
      `b2b:org:${params.organizationId}:branch:${params.branchId}:billing`,
    ];
    this.emitToRooms(rooms, params.event ?? 'b2b:invoice', params.data);
  }

  public emitB2bBranchToPortal(params: {
    organizationId: string;
    branchId?: string;
    action: string;
    data?: Record<string, unknown>;
  }): void {
    const rooms = new Set<string>([
      `b2b:org:${params.organizationId}:admin`,
      `b2b:org:${params.organizationId}:wo:all`,
    ]);
    if (params.branchId) {
      rooms.add(`b2b:org:${params.organizationId}:branch:${params.branchId}:wo`);
      rooms.add(`b2b:org:${params.organizationId}:branch:${params.branchId}:billing`);
    }
    this.emitToRooms(Array.from(rooms), 'b2b:branch', {
      organizationId: params.organizationId,
      branchId: params.branchId ?? null,
      action: params.action,
      at: new Date().toISOString(),
      ...(params.data ?? {}),
    });
  }

  public emitB2bMemberToPortal(params: {
    organizationId: string;
    memberId?: string;
    action: string;
    data?: Record<string, unknown>;
  }): void {
    const rooms = new Set<string>([`b2b:org:${params.organizationId}:admin`]);
    if (params.memberId) {
      rooms.add(`b2b:member:${params.memberId}`);
    }
    this.emitToRooms(Array.from(rooms), 'b2b:member', {
      organizationId: params.organizationId,
      memberId: params.memberId ?? null,
      action: params.action,
      at: new Date().toISOString(),
      ...(params.data ?? {}),
    });
  }

  /**
   * Removes the given users' sockets from a booking room (e.g. the booking was
   * reassigned or a technician released it), so they stop receiving its
   * customer-facing events and location stream.
   */
  public evictUsersFromBookingRoom(bookingId: string, userIds: string[]): void {
    if (!this.server || !bookingId || userIds.length === 0) return;
    const userRooms = userIds.map((id) => this.roomManager.getUserRoom(id));
    this.server.in(userRooms).socketsLeave(this.roomManager.getBookingRoom(bookingId));
  }
}
