import { IsNotEmpty, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class GoogleAuthDto {
  @ApiProperty({ example: 'eyJhbGciOiJSUzI1NiIs...', description: 'Google OAuth ID token from frontend client' })
  @IsString()
  @IsNotEmpty()
  idToken!: string;
}
