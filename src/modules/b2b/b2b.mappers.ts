import { maskPhone } from './b2b-crypto.util';
import { B2B_POLICY_VERSION } from './b2b.constants';

/** Exact business-web DTOs (mubryx-business-web src/types/b2b.ts). */

export interface B2bOrganizationDto {
  id: string;
  internalCode: string;
  legalName: string;
  displayName: string;
  businessType: string;
  loginId: string;
  loginEmail: string | null;
  coordinatorName: string;
  coordinatorPhoneMasked: string;
  isActive: boolean;
}

export interface B2bBranchDto {
  id: string;
  organizationId: string;
  name: string;
  code: string;
  addressLine: string;
  city: string;
  state: string;
  pinCode: string;
  isPinCovered: boolean;
  isActive: boolean;
  buildings: string[];
  policyVersion: string;
  /** IN_REVIEW until Mubryx approves an owner-requested branch. */
  status: 'IN_REVIEW' | 'APPROVED' | 'REJECTED';
  /** Mubryx's note on approval or the reason for rejection. */
  reviewNote: string | null;
}

export interface B2bMemberSummaryDto {
  id: string;
  organizationId: string;
  fullName: string;
  email: string;
  identifier?: string;
  designation?: string;
  phoneMasked: string;
  roles: string[];
  branchIds: string[];
  inviteStatus: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
}

/** Narrow projections — never fetch addresses, bookings or invoices here. */
export const ORG_DTO_SELECT = {
  id: true,
  internalCode: true,
  legalName: true,
  displayName: true,
  businessType: true,
  loginId: true,
  loginEmail: true,
  coordinatorName: true,
  coordinatorPhone: true,
  status: true,
  ownerMemberId: true,
} as const;

export const BRANCH_DTO_SELECT = {
  id: true,
  organizationId: true,
  name: true,
  code: true,
  addressLine: true,
  city: true,
  state: true,
  pinCode: true,
  isPinCovered: true,
  isActive: true,
  buildings: true,
  policyVersion: true,
  status: true,
  reviewNote: true,
} as const;

export const MEMBER_DTO_SELECT = {
  id: true,
  organizationId: true,
  fullName: true,
  email: true,
  identifier: true,
  designation: true,
  phone: true,
  roles: true,
  status: true,
  branchGrants: {
    select: { branchId: true, branch: { select: { isActive: true } } },
  },
} as const;

export function toOrganizationDto(org: any): B2bOrganizationDto {
  return {
    id: org.id,
    internalCode: org.internalCode,
    legalName: org.legalName,
    displayName: org.displayName,
    businessType: org.businessType,
    loginId: org.loginId,
    loginEmail: org.loginEmail,
    coordinatorName: org.coordinatorName,
    coordinatorPhoneMasked: maskPhone(org.coordinatorPhone),
    isActive: org.status === 'ACTIVE',
  };
}

export function toBranchDto(b: any): B2bBranchDto {
  return {
    id: b.id,
    organizationId: b.organizationId,
    name: b.name,
    code: b.code,
    addressLine: b.addressLine,
    city: b.city,
    state: b.state,
    pinCode: b.pinCode,
    isPinCovered: Boolean(b.isPinCovered),
    isActive: Boolean(b.isActive),
    buildings: Array.isArray(b.buildings) ? b.buildings : [],
    policyVersion: b.policyVersion || B2B_POLICY_VERSION,
    status: b.status ?? 'APPROVED',
    reviewNote: b.reviewNote ?? null,
  };
}

/**
 * The designated owner is surfaced with the existing ADMIN UI role. The role
 * array is presentation only; ownership is `organization.ownerMemberId`.
 */
export function toMemberDto(
  m: any,
  ownerMemberId: string | null | undefined,
): B2bMemberSummaryDto {
  const roles = new Set<string>(
    Array.isArray(m.roles) && m.roles.length ? m.roles : ['MEMBER'],
  );
  if (ownerMemberId && m.id === ownerMemberId) roles.add('ADMIN');
  const branchIds = (m.branchGrants || [])
    .filter((g: any) => g.branch?.isActive !== false)
    .map((g: any) => g.branchId);
  const dto: B2bMemberSummaryDto = {
    id: m.id,
    organizationId: m.organizationId,
    fullName: m.fullName,
    email: m.email,
    phoneMasked: maskPhone(m.phone),
    roles: Array.from(roles),
    branchIds,
    inviteStatus:
      m.status === 'INVITED'
        ? 'INVITED'
        : m.status === 'SUSPENDED'
          ? 'SUSPENDED'
          : 'ACTIVE',
  };
  if (m.identifier) dto.identifier = m.identifier;
  if (m.designation) dto.designation = m.designation;
  return dto;
}

export interface B2bCapabilitiesDto {
  isOwner: boolean;
  canReadRoster: boolean;
  canManageRoster: boolean;
  canReadBilling: boolean;
}

/**
 * Single source of truth for B2B portal UI & API capabilities.
 * Owners and Admins can manage roster and view bills; Billing Contacts
 * can view/download issued invoices for their granted branches.
 */
export function toCapabilities(opts: {
  isOwner: boolean;
  roles: ReadonlyArray<string> | undefined | null;
}): B2bCapabilitiesDto {
  const roles = opts.roles ?? [];
  const isAdmin = opts.isOwner || roles.includes('ADMIN');
  return {
    isOwner: opts.isOwner,
    canReadRoster: isAdmin,
    canManageRoster: opts.isOwner,
    canReadBilling: isAdmin || roles.includes('BILLING_CONTACT'),
  };
}
