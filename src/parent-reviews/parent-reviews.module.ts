import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AdminParentReviewsController, ParentReviewsController } from './parent-reviews.controller';
import { ParentReviewsSchema } from './parent-reviews.schema';
import { ParentReviewsService } from './parent-reviews.service';

@Module({
  imports: [MongooseModule.forFeature([{ name: 'ParentReviews', schema: ParentReviewsSchema }])],
  providers: [ParentReviewsService],
  controllers: [ParentReviewsController, AdminParentReviewsController],
})
export class ParentReviewsModule {}
