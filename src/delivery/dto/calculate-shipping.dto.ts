import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsIn,
  Matches,
  Min,
} from 'class-validator';

export class CalculateShippingDto {
  @ApiProperty({ example: '110001' })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[1-9]\d{5}$/, { message: 'Invalid 6-digit Indian destination pincode' })
  destinationPincode: string;

  @ApiProperty({ example: 500, description: 'Parcel weight in grams' })
  @IsNumber()
  @Min(1)
  weightGrams: number;

  @ApiProperty({ example: 30, required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  lengthCm?: number;

  @ApiProperty({ example: 25, required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  breadthCm?: number;

  @ApiProperty({ example: 8, required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  heightCm?: number;

  @ApiProperty({ example: 'Pre-paid', enum: ['Pre-paid', 'COD'] })
  @IsIn(['Pre-paid', 'COD'])
  paymentMode: 'Pre-paid' | 'COD';

  @ApiProperty({ example: 0, required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  codAmount?: number;

  @ApiProperty({ example: 'Express', required: false, enum: ['Express', 'Surface'] })
  @IsOptional()
  @IsIn(['Express', 'Surface'])
  shippingMode?: 'Express' | 'Surface';

  @ApiProperty({ required: false, description: 'Optional orderId to save estimate on order' })
  @IsOptional()
  @IsString()
  orderId?: string;
}
