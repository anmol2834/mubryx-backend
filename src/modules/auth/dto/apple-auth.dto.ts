import { IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AppleAuthDto {
  @ApiProperty({ example: 'eyJhbGciOiJSUzI1NiIs...', description: 'Apple Sign-In identity token from client' })
  @IsString()
  @IsNotEmpty()
  identityToken!: string;

  @ApiPropertyOptional({ example: 'John Doe', description: 'Full name provided during first Apple Sign-In' })
  @IsOptional()
  @IsString()
  fullName?: string;
}
