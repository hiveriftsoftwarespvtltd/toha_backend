import { PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsString, Length, Matches, Max, Min } from 'class-validator';

// Keep JSON types strict even with global implicit conversion enabled.
const rawValue = ({ obj, key }) => obj[key];
const trimmed = ({ obj, key }) => typeof obj[key] === 'string' ? obj[key].trim() : obj[key];

export class SectionVisibilityDto {
  @Transform(rawValue)
  @IsBoolean()
  enabled: boolean;
}

export class ParentReviewDto {
  @Transform(trimmed)
  @IsString()
  @Length(1, 60)
  name: string;

  @Transform(trimmed)
  @IsString()
  @Length(1, 60)
  city: string;

  @Transform(rawValue)
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  month: string;

  @Transform(rawValue)
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @Transform(trimmed)
  @IsString()
  @Length(1, 500)
  comment: string;

  @Transform(rawValue)
  @IsBoolean()
  verified: boolean;

  @Transform(rawValue)
  @IsBoolean()
  visible: boolean;
}

export class UpdateParentReviewDto extends PartialType(ParentReviewDto, {
  skipNullProperties: false,
}) {}
