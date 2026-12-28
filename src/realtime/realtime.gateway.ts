import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server } from 'socket.io';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RealtimeService } from './services/realtime.service';
import { SocketAuthMiddleware } from './middleware/socket-auth.middleware';
import { SocketRoomManagerService } from './services/socket-room-manager.service';
import {
  AuthenticatedSocket,
  TechnicianLocationPayload,
} from './interfaces/realtime.interface';
import { RealtimeEventDto } from './dto/realtime-event.dto';
import { REALTIME_EVENTS } from './constants/realtime-events.constant';
import { UserRole } from '../generated/prisma/client';

@WebSocketGateway({
  // Auth is token-based (handshake auth), never cookie-based, so reflecting
  // the caller's origin is safe and lets the admin web console connect from
  // any deployed origin.
  cors: {
    origin: true,
    credentials: true,
  },
  transports: ['websocket', 'polling'],
  allowUpgrades: true,
  // Heartbeat every 20s keeps mobile NAT / Nginx idle timers alive and detects
  // a dead peer within ~40s on both sides.
  pingInterval: 20000,
  pingTimeout: 20000,
  connectTimeout: 20000,
  maxHttpBufferSize: 1e6,
  // Short network drops (tunnels, Wi-Fi<->4G, app switch) resume the SAME
  // session: rooms are restored and every packet missed during the gap is
  // replayed automatically. Auth middleware still runs on every resume.
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: false,
  },
})
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly realtimeService: RealtimeService,
    private readonly authMiddleware: SocketAuthMiddleware,
    private readonly roomManager: SocketRoomManagerService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Called once when the Socket.IO server initializes attached to HTTP server.
   */
  afterInit(server: Server): void {
    // 1. Attach auth middleware to handshake lifecycle
    server.use(this.authMiddleware.use());

    // 2. Register active Socket.IO server with RealtimeService
    this.realtimeService.setServer(server);

    this.logger.log(
      'RealtimeGateway initialized successfully attached to HTTP server',
    );
  }

  /**
   * Called upon successful client authentication & connection.
   */
  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    const user = client.data.user;
    const b2bActor = client.data.b2bActor;

    if (!user && !b2bActor) {
      this.logger.warn(
        `Unauthenticated client attempt on socket ${client.id}. Disconnecting.`,
      );
      client.disconnect(true);
      return;
    }

    const recovered = Boolean((client as any).recovered);
    try {
      // Auto-join default user/role/B2B rooms (idempotent; also restored on recovery).
      await this.roomManager.joinDefaultRooms(client);
    } catch (err: any) {
      this.logger.error(
        `Room setup failed for socket ${client.id}; keeping connection and base room`,
        err?.stack,
      );
      try {
        if (user) {
          await client.join(this.roomManager.getUserRoom(user.userId));
        } else if (b2bActor) {
          await client.join(this.roomManager.getB2bMemberRoom(b2bActor.memberId));
        }
      } catch {
        // ignore
      }
    }

    const transport = (client as any).conn?.transport?.name || 'unknown';
    const ack = RealtimeEventDto.create(
      'system:connected',
      user
        ? {
            socketId: client.id,
            userId: user.userId,
            role: user.role,
            transport,
            recovered,
            serverTime: new Date().toISOString(),
          }
        : {
            socketId: client.id,
            b2bMemberId: b2bActor!.memberId,
            organizationId: b2bActor!.organizationId,
            transport,
            recovered,
            serverTime: new Date().toISOString(),
          },
    );
    client.emit('system:connected', ack);

    this.logger.log(
      user
        ? `[RealtimeGateway] Client connected: socketId=${client.id} userId=${user.userId} role=${user.role} transport=${transport} recovered=${recovered}`
        : `[RealtimeGateway] B2B client connected: socketId=${client.id} memberId=${b2bActor!.memberId} org=${b2bActor!.organizationId} transport=${transport} recovered=${recovered}`,
    );
  }

  /**
   * Called upon client disconnect.
   */
  private readonly socketRates = new WeakMap<
    AuthenticatedSocket,
    Map<string, { count: number; resetAt: number }>
  >();

  private allowSocketEvent(
    client: AuthenticatedSocket,
    event: string,
    max: number,
    windowMs: number,
  ): boolean {
    let bucket = this.socketRates.get(client);
    if (!bucket) {
      bucket = new Map();
      this.socketRates.set(client, bucket);
    }
    const now = Date.now();
    const cur = bucket.get(event);
    if (!cur || now >= cur.resetAt) {
      bucket.set(event, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (cur.count >= max) return false;
    cur.count += 1;
    return true;
  }

  async beforeApplicationShutdown(): Promise<void> {
    if (this.server) {
      try {
        this.server.emit('system:restarting', { reconnectJitterMs: 5000 });
        await new Promise((r) => setTimeout(r, 150));
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
      } catch {
        // Ignore close errors during shutdown
      }
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    const user = client.data?.user;
    const b2bActor = client.data?.b2bActor;
    const reason = (client as any).disconnectReason || 'client_or_network_closed';
    this.logger.log(
      b2bActor && !user
        ? `[RealtimeGateway] B2B client disconnected: socketId=${client.id} memberId=${b2bActor.memberId} org=${b2bActor.organizationId} reason=${reason}`
        : `[RealtimeGateway] Client disconnected: socketId=${client.id} userId=${user?.userId || 'unknown'} role=${user?.role || 'unknown'} reason=${reason}`,
    );
  }

  // ─── Socket Message Handlers ────────────────────────────────────────────────

  /**
   * Allows authorized clients to subscribe to updates for a specific booking.
   */
  @SubscribeMessage('booking:join')
  async handleJoinBooking(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { bookingId: string },
  ) {
    if (!data || !data.bookingId) {
      return { success: false, error: 'bookingId is required' };
    }

    if (!this.allowSocketEvent(client, 'booking:join', 12, 10_000)) {
      return { success: false, error: 'Rate limit exceeded' };
    }

    const success = await this.roomManager.authorizeAndJoinBookingRoom(
      client,
      data.bookingId,
    );
    if (!success) {
      return {
        success: false,
        error: 'Forbidden: You are not authorized for this booking',
      };
    }

    return { success: true, bookingId: data.bookingId };
  }

  /**
   * Allows clients to leave a booking room.
   */
  @SubscribeMessage('booking:leave')
  async handleLeaveBooking(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { bookingId: string },
  ) {
    if (data && data.bookingId) {
      await this.roomManager.leaveBookingRoom(client, data.bookingId);
    }
    return { success: true };
  }

  /**
   * Handles real-time location updates emitted by active technicians.
   */
  @SubscribeMessage('technician:location_update')
  async handleTechnicianLocationUpdate(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody()
    data: {
      bookingId: string;
      latitude: number;
      longitude: number;
      heading?: number;
      speed?: number;
    },
  ) {
    const user = client.data.user;

    const userRoles = user?.roles?.length ? user.roles : user ? [user.role] : [];
    if (!user || !userRoles.includes(UserRole.TECHNICIAN)) {
      return {
        success: false,
        error: 'Forbidden: Only technicians can transmit location updates',
      };
    }

    if (
      !data ||
      !data.bookingId ||
      typeof data.latitude !== 'number' ||
      typeof data.longitude !== 'number'
    ) {
      return { success: false, error: 'Invalid location payload format' };
    }

    if (!this.allowSocketEvent(client, 'technician:location_update', 2, 3_000)) {
      return { success: false, error: 'Location update rate limited' };
    }

    if (
      !Number.isFinite(data.latitude) ||
      !Number.isFinite(data.longitude) ||
      Math.abs(data.latitude) > 90 ||
      Math.abs(data.longitude) > 180
    ) {
      return { success: false, error: 'Invalid location payload format' };
    }

    // Only the technician assigned to this booking, while the job is active.
    const isAuthorized = await this.roomManager.canPublishLocation(
      user,
      data.bookingId,
    );
    if (!isAuthorized) {
      return {
        success: false,
        error: 'Forbidden: You are not assigned to this booking',
      };
    }

    const techProfileId = await this.roomManager.getTechnicianProfileId(user.userId);
    const payload: TechnicianLocationPayload = {
      bookingId: data.bookingId,
      technicianId: techProfileId || user.userId,
      technicianUserId: user.userId,
      latitude: data.latitude,
      longitude: data.longitude,
      heading: data.heading,
      speed: data.speed,
      timestamp: new Date().toISOString(),
    };

    this.realtimeService.emitTechnicianLocation(payload);
    return { success: true };
  }

  /**
   * Lightweight connection heartbeat / latency ping.
   */
  @SubscribeMessage('ping')
  handlePing() {
    return { pong: true, timestamp: new Date().toISOString() };
  }

  /**
   * Real-time client synchronization after reconnect or foreground resume.
   */
  @SubscribeMessage('client:sync')
  async handleClientSync(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data?: { lastSyncedAt?: string; bookingIds?: string[] },
  ) {
    const user = client.data?.user;
    const b2bActor = client.data?.b2bActor;
    if (!user && !b2bActor) {
      return { success: false, error: 'Unauthenticated' };
    }

    if (!this.allowSocketEvent(client, 'client:sync', 3, 10_000)) {
      return { success: false, error: 'Sync rate limited' };
    }

    // Self-heal room membership on every sync (cheap, idempotent).
    try {
      await this.roomManager.joinDefaultRooms(client);
    } catch (err: any) {
      this.logger.warn(`client:sync room refresh failed for ${client.id}: ${err?.message}`);
    }

    if (b2bActor && !user) {
      return {
        success: true,
        socketId: client.id,
        b2bMemberId: b2bActor.memberId,
        organizationId: b2bActor.organizationId,
        recovered: Boolean((client as any).recovered),
        serverTime: new Date().toISOString(),
        rooms: Array.from(client.rooms),
      };
    }

    // Re-authorise and re-join the booking rooms the client is following.
    const requested = Array.isArray(data?.bookingIds)
      ? data!.bookingIds.filter((id) => typeof id === 'string' && id.length > 0).slice(0, 25)
      : [];
    const joinedBookings: string[] = [];
    for (const bookingId of requested) {
      try {
        if (await this.roomManager.authorizeAndJoinBookingRoom(client, bookingId)) {
          joinedBookings.push(bookingId);
        }
      } catch {
        // skip
      }
    }

    return {
      success: true,
      socketId: client.id,
      userId: user!.userId,
      role: user!.role,
      recovered: Boolean((client as any).recovered),
      serverTime: new Date().toISOString(),
      joinedBookings,
      rooms: Array.from(client.rooms),
    };
  }
}
