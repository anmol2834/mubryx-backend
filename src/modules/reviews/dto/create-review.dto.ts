import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsNumber, IsOptional, Min, Max } from 'class-validator';

export class CreateReviewDto {
  @ApiProperty({ example: 'serv_001', description: 'Service ID being rated' })
  @IsString()
  @IsNotEmpty()
  serviceId: string;

  @ApiPropertyOptional({ example: 'book_123', description: 'Associated booking ID' })
  @IsString()
  @IsOptional()
  bookingId?: string;

  @ApiProperty({ example: 5, description: 'Rating score from 1 to 5' })
  @IsNumber()
  @Min(1)
  @Max(5)
  rating: number;

  @ApiPropertyOptional({ example: 'Technician was punctual and did deep foam cleaning thoroughly!' })
  @IsString()
  @IsOptional()
  comment?: string;
}
