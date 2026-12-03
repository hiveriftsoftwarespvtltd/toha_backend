import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  IsIn,
  Matches,
} from 'class-validator';

export class CreateShipmentDto {
  @ApiProperty({ example: 'TK10482', description: 'Existing MongoDB Order ID' })
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @ApiProperty({ example: 500, description: 'Actual parcel weight in grams' })
  @IsNumber()
  @Min(1)
  packageWeight: number;

  @ApiProperty({ example: 30, description: 'Package length in cm' })
  @IsNumber()
  @Min(1)
  packageLength: number;

  @ApiProperty({ example: 25, description: 'Package breadth in cm' })
  @IsNumber()
  @Min(1)
  packageBreadth: number;

  @ApiProperty({ example: 8, description: 'Package height in cm' })
  @IsNumber()
  @Min(1)
  packageHeight: number;

  @ApiProperty({ example: 'Express', required: false, enum: ['Express', 'Surface'] })
  @IsOptional()
  @IsIn(['Express', 'Surface'])
  shippingMode?: 'Express' | 'Surface';

  @ApiProperty({ required: false, description: 'Optional idempotency key for safe retries' })
  @IsOptional()
  @IsString()
  idempotencyKey?: string;

  @ApiProperty({ required: false, description: 'Pre-fetch waybill before manifestation' })
  @IsOptional()
  prefetchWaybill?: boolean;
}

export class PickupRequestDto {
  @ApiProperty({ example: 'TK10482' })
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @ApiProperty({ example: '2026-12-04', description: 'Pickup date in YYYY-MM-DD format' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'pickupDate must be in YYYY-MM-DD format' })
  pickupDate: string;

  @ApiProperty({ example: '14:00:00', description: 'Pickup time in HH:mm:ss format' })
  @IsString()
  @Matches(/^\d{2}:\d{2}(:\d{2})?$/, { message: 'pickupTime must be in HH:mm or HH:mm:ss format' })
  pickupTime: string;

  @ApiProperty({ example: 1, required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  expectedPackageCount?: number;
}
