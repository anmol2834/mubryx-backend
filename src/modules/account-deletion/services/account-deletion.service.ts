import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { normalizeIndianPhoneNumber } from '../../../common/utils/phone.util';
import { SubmitAccountDeletionDto } from '../dto/submit-account-deletion.dto';
import {
  AdminAccountDeletionQueryDto,
  DeletionSortOrder,
} from '../dto/admin-account-deletion-query.dto';
import {
  RejectDeletionRequestDto,
  ApproveDeletionRequestDto,
} from '../dto/admin-account-deletion-action.dto';
import {
  AccountDeletionType,
  DeletionRequestStatus,
  BookingStatus,
  OnboardingStatus,
  Prisma,
} from '../../../generated/prisma/client';

@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly auditLogService: AuditLogService,
  ) {}

  /**
   * Generates a collision-resistant public reference ID: MDB-XXXXXXXX
   */
  private generateRequestId(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `MDB-${code}`;
  }

  /**
   * Rate limiting using Redis: max 5 requests per 15 minutes per IP and phone
   */
  private async checkRateLimit(ip: string, phone: string): Promise<void> {
    const windowSec = 900; // 15 minutes
    const maxAttempts = 5;

    const ipKey = `ratelimit:deletion:ip:${ip || 'unknown'}`;
    const phoneKey = `ratelimit:deletion:phone:${phone}`;

    const [ipCount, phoneCount] = await Promise.all([
      this.redis.incr(ipKey),
      this.redis.incr(phoneKey),
    ]);

    if (ipCount === 1) await this.redis.expire(ipKey, windowSec);
    if (phoneCount === 1) await this.redis.expire(phoneKey, windowSec);

    if (ipCount > maxAttempts || phoneCount > maxAttempts) {
      this.logger.warn(`Rate limit exceeded for deletion request: IP=${ip}, Phone=${phone}`);
      throw new HttpException(
        'Too many account deletion requests submitted. Please try again after 15 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * 1. Public Account Deletion Submission (Customer / Technician)
   */
  async submitRequest(
    dto: SubmitAccountDeletionDto,
    ip: string,
    userAgent: string,
  ) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException(
        'Please enter a valid 10-digit Indian mobile number (e.g., +91 98765 43210).',
      );
    }

    // Enforce rate limiting
    await this.checkRateLimit(ip, normalizedPhone);

    // Check duplicate pending / processing request
    const existingActiveRequest = await this.prisma.accountDeletionRequest.findFirst({
      where: {
        phoneNumber: normalizedPhone,
        accountType: dto.accountType,
        status: {
          in: [
            DeletionRequestStatus.PENDING,
            DeletionRequestStatus.PROCESSING,
            DeletionRequestStatus.APPROVED,
          ],
        },
      },
    });

    if (existingActiveRequest) {
      throw new ConflictException(
        'We already have an active deletion request for this account. Our Mubryx team will review it manually and contact you if additional verification is required.',
      );
    }

    // Resolve user account if registered
    const user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
      include: {
        customerProfile: true,
        technicianProfile: true,
      },
    });

    // Generate unique Request ID
    let requestId = this.generateRequestId();
    let collisionCheck = await this.prisma.accountDeletionRequest.findUnique({
      where: { requestId },
    });
    while (collisionCheck) {
      requestId = this.generateRequestId();
      collisionCheck = await this.prisma.accountDeletionRequest.findUnique({
        where: { requestId },
      });
    }

    const created = await this.prisma.accountDeletionRequest.create({
      data: {
        requestId,
        accountType: dto.accountType,
        phoneNumber: normalizedPhone,
        userId: user?.id || null,
        reason: dto.reason.trim(),
        status: DeletionRequestStatus.PENDING,
        ipAddress: ip || null,
        userAgent: userAgent || null,
        metadata: {
          matchedUser: Boolean(user),
          userRole: user?.role || null,
        },
      },
    });

    // Non-blocking notification if user account exists
    if (user) {
      try {
        await this.prisma.notification.create({
          data: {
            recipientId: user.id,
            type: 'ACCOUNT_DELETION_SUBMITTED',
            title: 'Account Deletion Request Received',
            message: `We received your request to delete your Mubryx account (Ref: ${requestId}). Our team is reviewing it manually.`,
            metadata: { requestId, accountType: dto.accountType },
          },
        });
      } catch (err: any) {
        this.logger.warn(`Could not create deletion notification: ${err?.message}`);
      }
    }

    this.logger.log(
      `Account deletion request submitted: ${requestId} (${dto.accountType}) for phone ${normalizedPhone.slice(-4)}`,
    );

    return {
      success: true,
      message:
        'Your account deletion request has been successfully submitted. Our Mubryx team will review your request manually. Your account will remain active until the request is reviewed and processed.',
      requestId: created.requestId,
      accountType: created.accountType,
      requestedAt: created.requestedAt,
    };
  }

  /**
   * 2. Admin: Get paginated list of deletion requests
   */
  async getAdminRequests(query: AdminAccountDeletionQueryDto) {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.AccountDeletionRequestWhereInput = {};

    if (query.status) {
      where.status = query.status;
    }

    if (query.accountType) {
      where.accountType = query.accountType;
    }

    if (query.search && query.search.trim().length > 0) {
      const s = query.search.trim();
      where.OR = [
        { phoneNumber: { contains: s } },
        { requestId: { contains: s.toUpperCase() } },
        { user: { name: { contains: s, mode: 'insensitive' } } },
        { user: { phone: { contains: s } } },
      ];
    }

    const orderBy: Prisma.AccountDeletionRequestOrderByWithRelationInput = {
      requestedAt: query.sort === DeletionSortOrder.OLDEST ? 'asc' : 'desc',
    };

    const [total, items] = await Promise.all([
      this.prisma.accountDeletionRequest.count({ where }),
      this.prisma.accountDeletionRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              phone: true,
              role: true,
              isActive: true,
              createdAt: true,
              technicianProfile: {
                select: {
                  id: true,
                  fullName: true,
                  onboardingStatus: true,
                  isOnline: true,
                },
              },
            },
          },
        },
      }),
    ]);

    // Aggregate counts for admin dashboard quick stats
    const [pendingCount, completedCount, rejectedCount] = await Promise.all([
      this.prisma.accountDeletionRequest.count({ where: { status: DeletionRequestStatus.PENDING } }),
      this.prisma.accountDeletionRequest.count({ where: { status: DeletionRequestStatus.COMPLETED } }),
      this.prisma.accountDeletionRequest.count({ where: { status: DeletionRequestStatus.REJECTED } }),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      stats: {
        pending: pendingCount,
        completed: completedCount,
        rejected: rejectedCount,
      },
    };
  }

  /**
   * 3. Admin: Get detailed single deletion request with account diagnostics
   */
  async getAdminRequestById(id: string) {
    const request = await this.prisma.accountDeletionRequest.findFirst({
      where: {
        OR: [{ id }, { requestId: id }],
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
            technicianProfile: {
              select: {
                id: true,
                fullName: true,
                contact: true,
                currentCity: true,
                onboardingStatus: true,
                isOnline: true,
                rating: true,
                totalRatings: true,
                bankDetails: {
                  select: {
                    bankName: true,
                    isVerified: true,
                    upiVerified: true,
                  },
                },
                wallet: {
                  select: {
                    availableBalance: true,
                  },
                },
              },
            },
            _count: {
              select: {
                bookings: true,
                addresses: true,
                sessions: { where: { isActive: true } },
                reviews: true,
              },
            },
          },
        },
      },
    });

    if (!request) {
      throw new NotFoundException(`Account deletion request with identifier '${id}' was not found.`);
    }

    // Check for any active in-progress bookings for risk assessment
    let activeBookingsCount = 0;
    if (request.userId) {
      activeBookingsCount = await this.prisma.booking.count({
        where: {
          OR: [
            { customerId: request.userId },
            { technician: { userId: request.userId } },
          ],
          status: {
            in: [
              BookingStatus.PENDING_MATCHING,
              BookingStatus.TECHNICIAN_SEARCHING,
              BookingStatus.PARTIALLY_ASSIGNED,
              BookingStatus.TECHNICIAN_ASSIGNED,
              BookingStatus.TECHNICIAN_ACCEPTED,
              BookingStatus.TECHNICIAN_ON_THE_WAY,
              BookingStatus.TECHNICIAN_ARRIVED,
              BookingStatus.SERVICE_STARTED,
            ],
          },
        },
      });
    }

    return {
      ...request,
      activeBookingsCount,
    };
  }

  /**
   * 4. Admin: Reject Deletion Request
   */
  async rejectRequest(
    id: string,
    dto: RejectDeletionRequestDto,
    adminId: string,
    ip: string,
    userAgent: string,
  ) {
    const request = await this.prisma.accountDeletionRequest.findFirst({
      where: { OR: [{ id }, { requestId: id }] },
    });

    if (!request) {
      throw new NotFoundException('Deletion request not found');
    }

    if (
      request.status !== DeletionRequestStatus.PENDING &&
      request.status !== DeletionRequestStatus.PROCESSING
    ) {
      throw new BadRequestException(
        `Only pending or processing requests can be rejected. Current status is ${request.status}.`,
      );
    }

    const updated = await this.prisma.accountDeletionRequest.update({
      where: { id: request.id },
      data: {
        status: DeletionRequestStatus.REJECTED,
        rejectionReason: dto.rejectionReason.trim(),
        adminRemark: dto.adminRemark?.trim() || null,
        reviewedById: adminId,
        reviewedAt: new Date(),
      },
    });

    // Notify user if account exists
    if (request.userId) {
      try {
        await this.prisma.notification.create({
          data: {
            recipientId: request.userId,
            type: 'ACCOUNT_DELETION_REJECTED',
            title: 'Account Deletion Request Update',
            message: `Your deletion request (${request.requestId}) was not approved: ${dto.rejectionReason.trim()}`,
            metadata: {
              requestId: request.requestId,
              reason: dto.rejectionReason.trim(),
            },
          },
        });
      } catch (err: any) {
        this.logger.warn(`Could not send rejection notification: ${err?.message}`);
      }
    }

    await this.auditLogService.log({
      userId: adminId,
      action: 'ACCOUNT_DELETION_REJECTED',
      resourceType: 'ACCOUNT_DELETION_REQUEST',
      resourceId: request.id,
      userPhone: request.phoneNumber,
      details: {
        requestId: request.requestId,
        accountType: request.accountType,
        rejectionReason: dto.rejectionReason,
        adminRemark: dto.adminRemark,
      },
      ipAddress: ip,
      userAgent: userAgent,
      status: 'SUCCESS',
    });

    return updated;
  }

  /**
   * 5. Admin: Approve and Execute Safe Transactional Deletion / Anonymization
   */
  async approveAndExecuteDeletion(
    id: string,
    dto: ApproveDeletionRequestDto,
    adminId: string,
    ip: string,
    userAgent: string,
  ) {
    const request = await this.prisma.accountDeletionRequest.findFirst({
      where: { OR: [{ id }, { requestId: id }] },
      include: {
        user: {
          include: {
            technicianProfile: true,
            customerProfile: true,
          },
        },
      },
    });

    if (!request) {
      throw new NotFoundException('Deletion request not found');
    }

    if (request.status === DeletionRequestStatus.COMPLETED) {
      throw new BadRequestException('This account deletion request has already been completed.');
    }

    // Mark as PROCESSING
    await this.prisma.accountDeletionRequest.update({
      where: { id: request.id },
      data: {
        status: DeletionRequestStatus.PROCESSING,
        reviewedById: adminId,
        reviewedAt: new Date(),
        processedAt: new Date(),
        adminRemark: dto.adminRemark?.trim() || request.adminRemark,
      },
    });

    // Resolve user if not linked initially
    let targetUser = request.user;
    if (!targetUser) {
      targetUser = await this.prisma.user.findUnique({
        where: { phone: request.phoneNumber },
        include: { technicianProfile: true, customerProfile: true },
      });
    }

    // If no user exists in database for this phone number:
    if (!targetUser) {
      const completed = await this.prisma.accountDeletionRequest.update({
        where: { id: request.id },
        data: {
          status: DeletionRequestStatus.COMPLETED,
          completedAt: new Date(),
          adminRemark:
            (dto.adminRemark ? `${dto.adminRemark} | ` : '') +
            'No registered account matched this mobile number. Request marked completed.',
        },
      });

      await this.auditLogService.log({
        userId: adminId,
        action: 'ACCOUNT_DELETION_COMPLETED_NO_RECORD',
        resourceType: 'ACCOUNT_DELETION_REQUEST',
        resourceId: request.id,
        userPhone: request.phoneNumber,
        details: { requestId: request.requestId, accountType: request.accountType },
        ipAddress: ip,
        userAgent: userAgent,
        status: 'SUCCESS',
      });

      return {
        success: true,
        message: 'No active account found for this phone number. Deletion request marked as completed.',
        requestId: request.requestId,
        status: DeletionRequestStatus.COMPLETED,
      };
    }

    // Safety check: Validate no active ongoing bookings
    const activeBookingStatuses = [
      BookingStatus.PENDING_MATCHING,
      BookingStatus.TECHNICIAN_SEARCHING,
      BookingStatus.PARTIALLY_ASSIGNED,
      BookingStatus.TECHNICIAN_ASSIGNED,
      BookingStatus.TECHNICIAN_ACCEPTED,
      BookingStatus.TECHNICIAN_ON_THE_WAY,
      BookingStatus.TECHNICIAN_ARRIVED,
      BookingStatus.SERVICE_STARTED,
    ];

    if (!dto.force) {
      if (request.accountType === AccountDeletionType.CUSTOMER) {
        const activeCount = await this.prisma.booking.count({
          where: {
            customerId: targetUser.id,
            status: { in: activeBookingStatuses },
          },
        });
        if (activeCount > 0) {
          const errMsg = `Cannot delete customer account: ${activeCount} active booking(s) currently in progress. Complete or cancel bookings first.`;
          await this.prisma.accountDeletionRequest.update({
            where: { id: request.id },
            data: {
              status: DeletionRequestStatus.FAILED,
              failureReason: errMsg,
            },
          });
          throw new BadRequestException(errMsg);
        }
      } else if (request.accountType === AccountDeletionType.TECHNICIAN && targetUser.technicianProfile) {
        const activeCount = await this.prisma.booking.count({
          where: {
            technicianId: targetUser.technicianProfile.id,
            status: { in: activeBookingStatuses },
          },
        });
        if (activeCount > 0) {
          const errMsg = `Cannot delete technician account: ${activeCount} active assigned job(s) in progress.`;
          await this.prisma.accountDeletionRequest.update({
            where: { id: request.id },
            data: {
              status: DeletionRequestStatus.FAILED,
              failureReason: errMsg,
            },
          });
          throw new BadRequestException(errMsg);
        }
      }
    }

    // Execute transactional safe deletion & anonymization
    try {
      await this.prisma.$transaction(
        async (tx) => {
          const userId = targetUser.id;

          // 1. Immediately revoke and terminate all active sessions & refresh tokens
          await tx.session.updateMany({
            where: { userId },
            data: { isActive: false },
          });
          await tx.refreshToken.updateMany({
            where: { userId },
            data: { isRevoked: true },
          });

          // 2. Delete push notification tokens to prevent any further mobile pushes
          await tx.devicePushToken.deleteMany({
            where: { userId },
          });

          // 3. Clear cart and active cart items
          await tx.cart.deleteMany({
            where: { customerId: userId },
          });

          // 4. Clear personal notifications
          await tx.notification.deleteMany({
            where: { recipientId: userId },
          });

          // 5. Customer Specific Data Handling:
          if (request.accountType === AccountDeletionType.CUSTOMER) {
            // Unlink and delete addresses not referenced by historical bookings
            await tx.customerAddress.deleteMany({
              where: {
                customerId: userId,
                bookings: { none: {} },
              },
            });

            // Anonymize any addresses retained for booking foreign keys
            await tx.customerAddress.updateMany({
              where: { customerId: userId },
              data: {
                completeAddress: 'Anonymized Address (Account Deleted)',
                landmark: null,
                latitude: null,
                longitude: null,
              },
            });

            // Scrub customer notes and GPS coordinates from past bookings while preserving financial ledger
            await tx.booking.updateMany({
              where: { customerId: userId },
              data: {
                customerNotes: null,
                customerCurrentLat: null,
                customerCurrentLng: null,
                snapshotLandmark: null,
              },
            });

            // Scrub User record: set inactive, anonymize name/email, and release phone number with unique prefix
            const releasedPhone = `del_${Date.now()}_${userId.slice(-6)}`;
            await tx.user.update({
              where: { id: userId },
              data: {
                isActive: false,
                name: 'Deleted Customer',
                email: null,
                phone: releasedPhone,
              },
            });
          }

          // 6. Technician Specific Data Handling:
          if (request.accountType === AccountDeletionType.TECHNICIAN) {
            if (targetUser.technicianProfile) {
              const techId = targetUser.technicianProfile.id;

              // Deactivate and suspend technician profile
              await tx.technicianProfile.update({
                where: { id: techId },
                data: {
                  isOnline: false,
                  onboardingStatus: OnboardingStatus.SUSPENDED,
                  fullName: 'Deleted Technician',
                  contact: null,
                  dateOfBirth: null,
                  bio: null,
                  profilePhoto: null,
                  latitude: null,
                  longitude: null,
                  pinCode: null,
                },
              });

              // Redact bank details
              await tx.technicianBankDetails.updateMany({
                where: { technicianId: techId },
                data: {
                  bankName: 'REDACTED',
                  accountNumber: 'REDACTED',
                  ifsc: 'REDACTED',
                  accountHolder: 'REDACTED',
                  upiId: null,
                  isVerified: false,
                  upiVerified: false,
                },
              });

              // Remove verification documents metadata
              await tx.technicianDocument.deleteMany({
                where: { technicianId: techId },
              });
            }

            // Scrub User record
            const releasedPhone = `del_tech_${Date.now()}_${userId.slice(-6)}`;
            await tx.user.update({
              where: { id: userId },
              data: {
                isActive: false,
                name: 'Deleted Technician',
                email: null,
                phone: releasedPhone,
              },
            });
          }

          // 7. Mark AccountDeletionRequest as COMPLETED
          await tx.accountDeletionRequest.update({
            where: { id: request.id },
            data: {
              status: DeletionRequestStatus.COMPLETED,
              completedAt: new Date(),
              failureReason: null,
              userId: targetUser.id,
            },
          });
        },
        { timeout: 15000 },
      );

      // Audit Log
      await this.auditLogService.log({
        userId: adminId,
        action: 'ACCOUNT_DELETION_COMPLETED',
        resourceType: 'USER',
        resourceId: targetUser.id,
        userPhone: request.phoneNumber,
        details: {
          requestId: request.requestId,
          accountType: request.accountType,
          originalUserId: targetUser.id,
          adminId,
        },
        ipAddress: ip,
        userAgent: userAgent,
        status: 'SUCCESS',
      });

      this.logger.log(
        `Account deletion successfully completed for request ${request.requestId} (User: ${targetUser.id})`,
      );

      return {
        success: true,
        message: 'Account deletion and anonymization workflow completed successfully.',
        requestId: request.requestId,
        status: DeletionRequestStatus.COMPLETED,
      };
    } catch (err: any) {
      this.logger.error(
        `Failed to execute account deletion for ${request.requestId}: ${err?.message}`,
        err?.stack,
      );

      await this.prisma.accountDeletionRequest.update({
        where: { id: request.id },
        data: {
          status: DeletionRequestStatus.FAILED,
          failureReason: err?.message || 'Unexpected database error during transaction',
        },
      });

      await this.auditLogService.log({
        userId: adminId,
        action: 'ACCOUNT_DELETION_FAILED',
        resourceType: 'ACCOUNT_DELETION_REQUEST',
        resourceId: request.id,
        userPhone: request.phoneNumber,
        details: {
          requestId: request.requestId,
          error: err?.message,
        },
        ipAddress: ip,
        userAgent: userAgent,
        status: 'FAILURE',
        reason: err?.message,
      });

      throw new HttpException(
        `Account deletion transaction failed: ${err?.message}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * 6. Admin: Retry Failed Deletion
   */
  async retryDeletion(
    id: string,
    adminId: string,
    ip: string,
    userAgent: string,
  ) {
    const request = await this.prisma.accountDeletionRequest.findFirst({
      where: { OR: [{ id }, { requestId: id }] },
    });

    if (!request) {
      throw new NotFoundException('Deletion request not found');
    }

    if (request.status !== DeletionRequestStatus.FAILED) {
      throw new BadRequestException('Only requests with FAILED status can be retried.');
    }

    return this.approveAndExecuteDeletion(
      request.id,
      { adminRemark: 'Retried after resolving failure condition' },
      adminId,
      ip,
      userAgent,
    );
  }
}
