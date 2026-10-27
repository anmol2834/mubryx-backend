import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import {
  D2cApprovalRequestType,
  D2cApprovalStatus,
  D2cAssignmentStatus,
  D2cCancellationStatus,
  D2cCrmSyncStatus,
  D2cJobStatus,
  D2cOnboardingStatus,
} from '../../../../generated/prisma/client';

export class D2cCreateOemJobDto {
  @ApiProperty({
    example: 'INQ-2026-98421',
    description: 'Authoritative Inquiry Code copied from external CRM portal',
  })
  @IsNotEmpty({ message: 'Inquiry code is required' })
  @IsString()
  inquiryCode!: string;

  @ApiPropertyOptional({
    example: 'LG',
    default: 'LG',
    description: 'Appliance brand name (default: LG; also supports SAMSUNG, VOLTAS, DAIKIN, etc.)',
  })
  @IsOptional()
  @IsString()
  brandName?: string = 'LG';

  @ApiProperty({ example: 'Amit Shah' })
  @IsNotEmpty({ message: 'Customer name is required' })
  @IsString()
  customerName!: string;

  @ApiProperty({ example: '9876543210' })
  @IsNotEmpty({ message: 'Customer phone number is required' })
  @IsString()
  customerPhone!: string;

  @ApiPropertyOptional({ example: '9876543219' })
  @IsOptional()
  @IsString()
  alternatePhone?: string;

  @ApiProperty({ example: 'Flat 402, Shivalik Residency, Drive-In Road' })
  @IsNotEmpty({ message: 'Service address is required' })
  @IsString()
  serviceAddress!: string;

  @ApiProperty({
    example: 'Ahmedabad',
    description: 'City (Ahmedabad, Gandhinagar, Mumbai, Chennai)',
  })
  @IsNotEmpty({ message: 'City is required' })
  @IsString()
  city!: string;

  @ApiPropertyOptional({ example: '380052' })
  @IsOptional()
  @IsString()
  pinCode?: string;

  @ApiProperty({
    example: 'Air Conditioner',
    description: 'Appliance category (Air Conditioner, Refrigerator, etc.)',
  })
  @IsNotEmpty({ message: 'Appliance category is required' })
  @IsString()
  applianceCategory!: string;

  @ApiPropertyOptional({ example: 'LG-Dual-Inverter-1.5T' })
  @IsOptional()
  @IsString()
  modelNumber?: string;

  @ApiPropertyOptional({ example: 'SN789123456' })
  @IsOptional()
  @IsString()
  serialNumber?: string;

  @ApiPropertyOptional({
    example: 'IN_WARRANTY',
    description: 'IN_WARRANTY or OUT_OF_WARRANTY',
  })
  @IsOptional()
  @IsString()
  warrantyType?: string;

  @ApiPropertyOptional({ example: 'Cooling not sufficient, Error code CH-05' })
  @IsOptional()
  @IsString()
  reportedFault?: string;

  @ApiProperty({
    example: '2026-10-15T10:00:00.000Z',
    description: 'ISO 8601 appointment date/time',
  })
  @IsNotEmpty({ message: 'Appointment date is required' })
  @IsDateString()
  appointmentDate!: string;

  @ApiProperty({ example: '10:00 AM - 01:00 PM' })
  @IsNotEmpty({ message: 'Time slot is required' })
  @IsString()
  timeSlot!: string;

  @ApiPropertyOptional({ example: 'Customer requested technician call 30 mins before arrival' })
  @IsOptional()
  @IsString()
  adminRemarks?: string;

  @ApiPropertyOptional({ example: 'Copied from CRM: Urgent service request' })
  @IsOptional()
  @IsString()
  initialRemark?: string;

  @ApiPropertyOptional({ default: false, description: 'Mark job as high priority / high risk' })
  @IsOptional()
  @IsBoolean()
  isHighPriority?: boolean;

  @ApiPropertyOptional({ example: 'VIP Customer or Repeat Complaint' })
  @IsOptional()
  @IsString()
  priorityReason?: string;

  @ApiPropertyOptional({
    example: 'cuid_technician_123',
    description: 'Optional D2cTechnicianProfile ID to immediately assign',
  })
  @IsOptional()
  @IsString()
  assignedTechnicianId?: string;
}

export class D2cAssignJobDto {
  @ApiProperty({
    example: 'cuid_technician_123',
    description: 'D2cTechnicianProfile ID to assign this job to',
  })
  @IsNotEmpty({ message: 'Technician ID is required' })
  @IsString()
  technicianId!: string;

  @ApiPropertyOptional({
    example: 'Initial assignment by Operations Admin',
  })
  @IsOptional()
  @IsString()
  assignmentReason?: string;

  @ApiPropertyOptional({
    example: 'LG',
    description: 'Appliance brand name to update or transfer under (defaults to original job brand if omitted)',
  })
  @IsOptional()
  @IsString()
  brandName?: string;
}

export class D2cReassignJobDto {
  @ApiProperty({
    example: 'cuid_technician_456',
    description: 'Replacement D2cTechnicianProfile ID',
  })
  @IsNotEmpty({ message: 'Replacement technician ID is required' })
  @IsString()
  technicianId!: string;

  @ApiProperty({
    example: 'Original technician unavailable due to transit breakdown',
    description: 'Mandatory operational reason for technician reassignment',
  })
  @IsNotEmpty({ message: 'Reassignment reason is mandatory' })
  @IsString()
  reassignmentReason!: string;
}

export class D2cUpdatePriorityDto {
  @ApiProperty({ example: true, description: 'High priority flag' })
  @IsNotEmpty()
  @IsBoolean()
  isHighPriority!: boolean;

  @ApiPropertyOptional({ example: 'Customer escalation on social media' })
  @IsOptional()
  @IsString()
  reason?: string;
}

export class D2cApproveRequestDto {
  @ApiPropertyOptional({ example: 'Approved by Lead Supervisor' })
  @IsOptional()
  @IsString()
  remarks?: string;

  @ApiPropertyOptional({ description: 'Optional replacement technician ID for reassign requests' })
  @IsOptional()
  @IsString()
  replacementTechnicianId?: string;
}

export class D2cRejectRequestDto {
  @ApiProperty({ example: 'Same-day completion SLA is mandatory for this OEM ticket' })
  @IsNotEmpty({ message: 'Rejection reason is mandatory' })
  @IsString()
  reviewReason!: string;
}

export class D2cMarkCodeReceivedDto {
  @ApiPropertyOptional({ example: 'CANC-89412' })
  @IsOptional()
  @IsString()
  cancellationCode?: string;

  @ApiPropertyOptional({ example: 'Verified with customer over recorded call' })
  @IsOptional()
  @IsString()
  remark?: string;
}

export class D2cConfirmCrmCancellationDto {
  @ApiPropertyOptional({ example: 'Cancelled on OEM portal under ticket ref #LG-CRM-98421' })
  @IsOptional()
  @IsString()
  confirmationRemark?: string;

  @ApiPropertyOptional({ example: 'CRM-CANCEL-REF-9912' })
  @IsOptional()
  @IsString()
  crmReference?: string;
}

export class D2cRevokeCancellationDto {
  @ApiPropertyOptional({ example: '2026-10-15' })
  @IsOptional()
  @IsString()
  newDate?: string;

  @ApiPropertyOptional({ example: '10:00 AM - 01:00 PM' })
  @IsOptional()
  @IsString()
  newTimeSlot?: string;

  @ApiPropertyOptional({ example: 'cuid_technician_123' })
  @IsOptional()
  @IsString()
  technicianId?: string;

  @ApiPropertyOptional({ example: 'Customer agreed to reschedule service' })
  @IsOptional()
  @IsString()
  remark?: string;
}

export class D2cUpdateJobDetailsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerPhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  alternatePhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  serviceAddress?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  pinCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  applianceCategory?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  modelNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  adminRemarks?: string;
}

export class D2cAdminJobsQueryDto {
  @ApiPropertyOptional({ example: 'LG' })
  @IsOptional()
  @IsString()
  brand?: string;

  @ApiPropertyOptional({ example: 'Ahmedabad' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional({ enum: D2cJobStatus })
  @IsOptional()
  @IsEnum(D2cJobStatus)
  status?: D2cJobStatus;

  @ApiPropertyOptional({ enum: D2cCrmSyncStatus })
  @IsOptional()
  @IsEnum(D2cCrmSyncStatus)
  crmSyncStatus?: D2cCrmSyncStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  technicianId?: string;

  @ApiPropertyOptional({ description: 'Search customer name, phone, ticket number, or CRM lead ID' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Filter only pending/active jobs (exclude COMPLETED, CANCELLED, and cancellation states)' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === 1 || value === '1')
  @IsBoolean()
  pendingOnly?: boolean;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 20;
}

export class D2cAdminTechniciansQueryDto {
  @ApiPropertyOptional({ example: 'Ahmedabad' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional({ enum: D2cOnboardingStatus })
  @IsOptional()
  @IsEnum(D2cOnboardingStatus)
  status?: D2cOnboardingStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  isOnline?: boolean;

  @ApiPropertyOptional({ description: 'Filter only technicians eligible for job assignment (APPROVED or active UNDER_REVIEW leads)' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === 1 || value === '1')
  @IsBoolean()
  assignable?: boolean;

  @ApiPropertyOptional({ description: 'Search technician name or phone' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 20;
}

export class D2cUpdateTechnicianStatusDto {
  @ApiProperty({
    enum: D2cOnboardingStatus,
    example: D2cOnboardingStatus.APPROVED,
    description: 'APPROVED, REJECTED, SUSPENDED, UNDER_REVIEW',
  })
  @IsNotEmpty()
  @IsEnum(D2cOnboardingStatus)
  status!: D2cOnboardingStatus;

  @ApiPropertyOptional({ example: 'Aadhaar and Driving License verified successfully' })
  @IsOptional()
  @IsString()
  adminRemarks?: string;
}

export class D2cApprovalRequestsQueryDto {
  @ApiPropertyOptional({ enum: D2cApprovalRequestType })
  @IsOptional()
  @IsEnum(D2cApprovalRequestType)
  requestType?: D2cApprovalRequestType;

  @ApiPropertyOptional({ enum: D2cApprovalStatus })
  @IsOptional()
  @IsEnum(D2cApprovalStatus)
  status?: D2cApprovalStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  technicianId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 20;
}

export class D2cCancellationsQueryDto {
  @ApiPropertyOptional({ enum: D2cCancellationStatus })
  @IsOptional()
  @IsEnum(D2cCancellationStatus)
  cancellationStatus?: D2cCancellationStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  technicianId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 20;
}

export class D2cAuditLogsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  jobId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  inquiryCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  action?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  actorId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ default: 30 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  limit?: number = 30;
}

export class D2cUnassignJobDto {
  @ApiPropertyOptional({ description: 'Optional operational reason for unassigning technician' })
  @IsOptional()
  @IsString()
  unassignReason?: string;
}

export class D2cDeleteJobDto {
  @ApiPropertyOptional({ description: 'Optional reason for deleting job' })
  @IsOptional()
  @IsString()
  reason?: string;
}
