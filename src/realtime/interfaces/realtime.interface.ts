import { Socket } from 'socket.io';
import { UserRole } from '../../generated/prisma/client';

export interface AuthenticatedUser {
  userId: string;
  role: UserRole;
  roles?: UserRole[];
  sessionId?: string;
}

export interface AuthenticatedB2bActor {
  sessionId: string;
  organizationId: string;
  memberId: string;
  isOwner: boolean;
  roles: string[];
  branchIds: string[];
}

export interface SocketData {
  user?: AuthenticatedUser;
  b2bActor?: AuthenticatedB2bActor;
}

export type AuthenticatedSocket = Socket<any, any, any, SocketData>;

export interface BookingEventPayload {
  bookingId: string;
  bookingItemId?: string | null;
  bookingNumber: string;
  customerId: string;
  technicianId?: string | null;
  status: string;
  itemStatus?: string | null;
  previousStatus?: string | null;
  totalAmount?: number;
  serviceAddress?: {
    label: string;
    completeAddress: string;
    city?: string | null;
    latitude?: number | null;
    longitude?: number | null;
  };
  technician?: {
    id: string;
    fullName?: string | null;
    phone?: string | null;
    profilePhoto?: string | null;
  } | null;
  engineer?: {
    id?: string | null;
    name: string;
    photo: string | null;
    profilePhoto?: string | null;
    phone?: string | null;
    rating: string;
    completedJobs: number;
    distance?: string | null;
    isTopRated: boolean;
  } | null;
  otp?: string | null;
  happyCode?: string | null;
  invoiceNumber?: string | null;
  invoiceUrl?: string | null;
  reviewRequested?: boolean;
  review?: {
    id: string;
    rating: number;
    comment: string;
    suggestion?: string | null;
  } | null;
  estimatedArrival?: string | null;
  updatedAt?: string;
  revisionNumber?: number;
  customerCharge?: number;
  chargesCount?: number;
  approvedBy?: string;
  reconciledTotals?: any;
  reason?: string;
  [key: string]: any;
}

export interface TechnicianLocationPayload {
  bookingId: string;
  technicianId: string;
  technicianUserId?: string;
  latitude: number;
  longitude: number;
  heading?: number;
  speed?: number;
  accuracy?: number;
  timestamp: string;
}

export interface NotificationPayload {
  id?: string;
  userId: string;
  title: string;
  body: string;
  type: string;
  data?: Record<string, any>;
  createdAt: string;
}
