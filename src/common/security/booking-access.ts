import type { PrismaService } from '../../prisma/prisma.service';

/**
 * Who may see a booking's private data (rooms, invoice, estimates, files):
 *   - ADMIN / SUPER_ADMIN
 *   - the customer who owns it
 *   - a technician ASSIGNED to the booking or to one of its items
 *
 * Technicians who merely received a dispatch OFFER are deliberately excluded:
 * they get the offer through their personal rooms and must accept (atomically)
 * before they can follow the booking.
 */

export type BookingAccess = 'admin' | 'customer' | 'technician';

export interface AccessSubject {
  userId: string;
  role?: string | null;
  roles?: string[] | null;
}

export function isAdminSubject(user: AccessSubject | null | undefined): boolean {
  if (!user) return false;
  const roles = Array.isArray(user.roles) && user.roles.length > 0 ? user.roles : [user.role];
  return roles.includes('ADMIN') || roles.includes('SUPER_ADMIN');
}

export async function resolveBookingAccess(
  prisma: PrismaService,
  user: AccessSubject | null | undefined,
  bookingId: string,
): Promise<BookingAccess | null> {
  if (!user?.userId || !bookingId) return null;
  if (isAdminSubject(user)) return 'admin';

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      customerId: true,
      technicianId: true,
      items: { select: { technicianId: true } },
    },
  });
  if (!booking) return null;

  if (booking.customerId === user.userId) return 'customer';

  const profile = await prisma.technicianProfile.findUnique({
    where: { userId: user.userId },
    select: { id: true },
  });
  if (!profile) return null;

  const assigned =
    booking.technicianId === profile.id ||
    booking.items.some((i) => i.technicianId === profile.id);

  return assigned ? 'technician' : null;
}

/**
 * Stricter check for live-location publishing: the caller must be the
 * technician assigned to the booking (or an item) AND the job must be in an
 * active field state.
 */
export const LOCATION_SHARING_STATUSES = new Set([
  'TECHNICIAN_ASSIGNED',
  'TECHNICIAN_ACCEPTED',
  'PARTIALLY_ASSIGNED',
  'TECHNICIAN_ON_THE_WAY',
  'TECHNICIAN_ARRIVED',
  'SERVICE_STARTED',
]);

export async function canPublishTechnicianLocation(
  prisma: PrismaService,
  userId: string,
  bookingId: string,
): Promise<boolean> {
  const [profile, booking] = await Promise.all([
    prisma.technicianProfile.findUnique({ where: { userId }, select: { id: true } }),
    prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        status: true,
        technicianId: true,
        items: { select: { technicianId: true } },
      },
    }),
  ]);
  if (!profile || !booking) return false;
  if (!LOCATION_SHARING_STATUSES.has(booking.status as string)) return false;
  return (
    booking.technicianId === profile.id ||
    booking.items.some((i) => i.technicianId === profile.id)
  );
}
