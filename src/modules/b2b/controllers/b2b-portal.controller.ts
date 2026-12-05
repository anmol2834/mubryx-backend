import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { B2bActor, B2bRoute, CurrentB2bActor } from '../b2b.decorators';
import { B2bRosterService } from '../services/b2b-roster.service';
import { B2bBranchRequestDto, B2bMemberWriteDto } from '../dto/b2b-auth.dto';

/**
 * Authenticated business-portal routes. Organization, member and branches are
 * derived from the server session — never from the request body or the
 * browser's activeBranchId / role state.
 */
@B2bRoute({ session: true })
@Controller('b2b')
export class B2bPortalController {
  constructor(private readonly roster: B2bRosterService) {}

  @Get('branches')
  branches(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.listBranches(actor);
  }

  /** All branches incl. requests in review / rejected (owner + org admins). */
  @Get('admin/branches')
  orgBranches(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.listOrgBranches(actor);
  }

  /** Owner requests a branch; Mubryx verifies it before it can be used. */
  @Post('admin/branches')
  @HttpCode(HttpStatus.CREATED)
  requestBranch(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bBranchRequestDto,
  ) {
    return this.roster.requestBranch(actor, body);
  }

  @Delete('admin/branches/:id')
  withdrawBranch(@CurrentB2bActor() actor: B2bActor, @Param('id') id: string) {
    return this.roster.withdrawBranchRequest(actor, id);
  }

  @Get('admin/members')
  members(@CurrentB2bActor() actor: B2bActor) {
    return this.roster.listMembers(actor);
  }

  @Post('admin/members')
  @HttpCode(HttpStatus.CREATED)
  createMember(
    @CurrentB2bActor() actor: B2bActor,
    @Body() body: B2bMemberWriteDto,
  ) {
    return this.roster.createMember(actor, body);
  }

  @Patch('admin/members/:id')
  updateMember(
    @CurrentB2bActor() actor: B2bActor,
    @Param('id') id: string,
    @Body() body: B2bMemberWriteDto,
  ) {
    return this.roster.updateMember(actor, id, body);
  }

  @Delete('admin/members/:id')
  removeMember(@CurrentB2bActor() actor: B2bActor, @Param('id') id: string) {
    return this.roster.removeMember(actor, id);
  }
}
