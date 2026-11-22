import {
  Controller,
  Post,
  Body,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { FastifyRequest } from 'fastify';
import { AccountDeletionService } from '../services/account-deletion.service';
import { SubmitAccountDeletionDto } from '../dto/submit-account-deletion.dto';
import { Public } from '../../../common/decorators/public.decorator';

function getIpAndAgent(req: FastifyRequest) {
  const ip =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    '127.0.0.1';
  const userAgent = (req.headers['user-agent'] as string) || 'Unknown';
  return { ip, userAgent };
}

@ApiTags('Account Deletion')
@Public()
@Controller('account-deletion-requests')
export class AccountDeletionController {
  constructor(private readonly service: AccountDeletionService) {}

  @Public()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Submit a manual account deletion request (Customer or Technician)',
    description:
      'Creates a manual-review account deletion request record. Deletion does not happen immediately; requests are reviewed by administrators.',
  })
  @ApiResponse({
    status: 201,
    description: 'Account deletion request submitted successfully',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid input or mobile number format',
  })
  @ApiResponse({
    status: 409,
    description: 'An active deletion request already exists for this account',
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
  })
  async submit(
    @Body() dto: SubmitAccountDeletionDto,
    @Req() req: FastifyRequest,
  ) {
    const { ip, userAgent } = getIpAndAgent(req);
    return this.service.submitRequest(dto, ip, userAgent);
  }
}
