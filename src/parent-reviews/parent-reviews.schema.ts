import { Schema } from 'mongoose';
import { ParentReviewDto } from './parent-reviews.dto';

export interface ParentReviews {
  _id: string;
  enabled: boolean;
  cards: (ParentReviewDto & { id: string })[];
}

export const ParentReviewsSchema = new Schema<ParentReviews>({
  _id: String,
  enabled: { type: Boolean, required: true },
  cards: [{
    _id: false,
    id: { type: String, required: true },
    name: { type: String, required: true, maxlength: 60 },
    city: { type: String, required: true, maxlength: 60 },
    month: { type: String, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, maxlength: 500 },
    verified: { type: Boolean, default: false },
    visible: { type: Boolean, default: false },
  }],
});
