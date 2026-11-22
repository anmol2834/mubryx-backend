import {
  Controller,
  Get,
  Query,
  Req,
  NotFoundException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { LocationSearchService } from './services/location-search.service';
import {
  LocationSearchDto,
  PlaceDetailsQueryDto,
} from './dto/location-search.dto';

import { Public } from '../../common/decorators/public.decorator';
@ApiTags('Location Search')
@Public()
@Controller('location/search')
export class LocationSearchController {
  constructor(private readonly locationSearchService: LocationSearchService) {}

  @Get()
  @ApiOperation({
    summary:
      'Search locations, PGs, and places with multi-signal ranking and explicit location intent',
  })
  @ApiResponse({
    status: 200,
    description: 'Ranked location search results returned successfully',
  })
  async searchPlaces(@Query() query: LocationSearchDto, @Req() req: any) {
    // Safely extract user ID if authenticated via JWT token in header
    const userId = req?.user?.userId || req?.user?.sub || undefined;
    return this.locationSearchService.searchPlaces(query, userId);
  }

  @Get('details')
  @ApiOperation({
    summary: 'Get details and coordinates for a specific place ID',
  })
  @ApiResponse({
    status: 200,
    description: 'Place details retrieved',
  })
  async getPlaceDetails(@Query() query: PlaceDetailsQueryDto, @Req() req: any) {
    const userId = req?.user?.userId || req?.user?.sub || undefined;
    const details = await this.locationSearchService.getPlaceDetails(
      query.placeId,
      userId,
    );
    if (!details) {
      throw new NotFoundException('Place details not found');
    }
    return details;
  }
}
