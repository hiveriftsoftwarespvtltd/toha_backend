import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

export class TrackingQueryDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  refresh?: string;
}
