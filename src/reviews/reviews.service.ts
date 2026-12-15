import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Review, ReviewDocument } from './schemas/review.schema';
import { Product, ProductDocument } from '../products/schemas/product.schema';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { DeliveryStatus, OrderStatus } from '../common/enums';

@Injectable()
export class ReviewsService {
  constructor(
    @InjectModel(Review.name) private reviewModel: Model<ReviewDocument>,
    @InjectModel(Product.name) private productModel: Model<ProductDocument>,
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
  ) {}

  private escapeRegex(value: string): string {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private normalizeIndianPhone10(phone?: string): string {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 10) return '';
    const last10 = digits.slice(-10);
    if (last10 === '9876543210' || /^0+$/.test(last10)) return '';
    return last10;
  }

  private isPlaceholderEmail(email?: string): boolean {
    const clean = String(email || '').trim().toLowerCase();
    return (
      !clean ||
      clean === 'parent@tohaykids.com' ||
      clean === 'tohaykids@gmail.com' ||
      clean.endsWith('@phone.tohaykids.local')
    );
  }

  private async findProductByIdentifier(productId: string): Promise<ProductDocument | null> {
    const clean = String(productId || '').trim();
    if (!clean) return null;
    let product = await this.productModel.findOne({ id: clean }).exec();
    if (!product && /^[a-f\d]{24}$/i.test(clean)) {
      try {
        product = await this.productModel.findById(clean).exec();
      } catch {
        // ignore invalid ObjectId lookup
      }
    }
    return product;
  }

  private async findDeliveredOrderForProduct(
    userId: string,
    product: ProductDocument,
  ): Promise<{ user: UserDocument | null; deliveredOrder: OrderDocument | null }> {
    let user: UserDocument | null = null;
    if (userId && /^[a-f\d]{24}$/i.test(String(userId))) {
      try {
        user = await this.userModel.findById(userId).exec();
      } catch {
        user = null;
      }
    }

    const ownerFilters: any[] = [];
    if (user) {
      ownerFilters.push({ user: user._id });
      const cleanEmail = String(user.email || '').trim().toLowerCase();
      if (!this.isPlaceholderEmail(cleanEmail)) {
        ownerFilters.push({
          $and: [
            { $or: [{ user: null }, { user: { $exists: false } }] },
            { customerEmail: new RegExp(`^${this.escapeRegex(cleanEmail)}$`, 'i') },
          ],
        });
      }
      const phone10 = this.normalizeIndianPhone10(user.phone);
      if (phone10) {
        const phoneRegex = new RegExp(`${phone10.split('').join('\\D*')}$`);
        ownerFilters.push({
          $and: [
            { $or: [{ user: null }, { user: { $exists: false } }] },
            {
              $or: [
                { customerPhone: phoneRegex },
                { 'shippingAddress.phone': phoneRegex },
              ],
            },
          ],
        });
      }
    } else if (userId) {
      ownerFilters.push({ user: userId });
    }

    if (ownerFilters.length === 0) {
      return { user, deliveredOrder: null };
    }

    const productKeys = new Set(
      [product.id, product._id ? String(product._id) : '']
        .map((k) => String(k || '').trim())
        .filter(Boolean),
    );

    const candidateOrders = await this.orderModel
      .find({
        $and: [
          { $or: ownerFilters },
          {
            $or: [
              { orderStatus: new RegExp(`^${OrderStatus.DELIVERED}$`, 'i') },
              { deliveryStatus: new RegExp(`^${DeliveryStatus.DELIVERED}$`, 'i') },
            ],
          },
        ],
      })
      .sort({ createdAt: -1 })
      .exec();

    const deliveredOrder =
      (candidateOrders || []).find((ord) =>
        (ord.items || []).some((item: any) =>
          productKeys.has(String(item?.productId || item?.id || '').trim()),
        ),
      ) || null;

    return { user, deliveredOrder };
  }

  async findProductReviews(productId: string) {
    const product = await this.findProductByIdentifier(productId);
    const lookupKey = product?.id || String(productId || '').trim();
    return await this.reviewModel
      .find({ productId: lookupKey, status: 'Approved' })
      .sort({ createdAt: -1 })
      .exec();
  }

  async findMyReviews(userId: string) {
    if (!userId) return [];
    return await this.reviewModel
      .find({ user: userId })
      .sort({ createdAt: -1 })
      .exec();
  }

  async getReviewEligibility(userId: string, productId: string) {
    const product = await this.findProductByIdentifier(productId);
    if (!product) {
      throw new NotFoundException(`Product #${productId} not found`);
    }

    const existingReview = userId
      ? await this.reviewModel
          .findOne({ productId: product.id, user: userId })
          .exec()
      : null;

    const { deliveredOrder } = userId
      ? await this.findDeliveredOrderForProduct(userId, product)
      : { deliveredOrder: null };

    const hasDeliveredPurchase = Boolean(deliveredOrder);
    const alreadyReviewed = Boolean(existingReview);

    return {
      productId: product.id,
      hasDeliveredPurchase,
      alreadyReviewed,
      canReview: hasDeliveredPurchase && !alreadyReviewed,
      existingReview: existingReview || null,
    };
  }

  async findAllAdminReviews() {
    return await this.reviewModel.find().sort({ createdAt: -1 }).exec();
  }

  async createReview(
    userId: string,
    customerName: string,
    data: {
      productId: string;
      rating: number;
      title?: string;
      comment: string;
      images?: string[];
    },
  ) {
    const product = await this.findProductByIdentifier(data?.productId);
    if (!product) {
      throw new NotFoundException(`Product #${data?.productId} not found`);
    }

    const numericRating = Math.round(Number(data?.rating));
    if (!Number.isFinite(numericRating) || numericRating < 1 || numericRating > 5) {
      throw new BadRequestException('Please select a star rating between 1 and 5.');
    }

    const cleanComment = String(data?.comment || '').trim();
    if (cleanComment.length < 3) {
      throw new BadRequestException('Please write at least a few words about the outfit.');
    }

    const { user, deliveredOrder } = await this.findDeliveredOrderForProduct(userId, product);
    if (!deliveredOrder) {
      throw new ForbiddenException(
        'Only customers whose order for this product has been delivered can submit a review.',
      );
    }

    const existingReview = await this.reviewModel
      .findOne({ productId: product.id, user: user?._id || userId })
      .exec();
    if (existingReview) {
      throw new BadRequestException('You have already submitted a review for this product.');
    }

    const cleanTitle = String(data?.title || '').trim() || 'Verified Customer Review';
    const id = `rev-${Date.now()}`;
    const newReview = new this.reviewModel({
      id,
      product: product._id,
      user: user?._id || userId,
      productId: product.id,
      productName: product.name,
      customerName: customerName || user?.name || 'Verified Parent',
      customerEmail: user?.email && !this.isPlaceholderEmail(user.email) ? user.email : '',
      rating: numericRating,
      title: cleanTitle,
      comment: cleanComment.slice(0, 1500),
      images: Array.isArray(data?.images) ? data.images.slice(0, 5) : [],
      status: 'Approved',
      isVerifiedPurchase: true,
    });

    const saved = await newReview.save();
    await this.recalculateProductRating(product.id);
    return saved;
  }

  async updateStatus(id: string, status: string) {
    const review = await this.reviewModel.findOneAndUpdate({ id }, { status }, { new: true }).exec();
    if (!review) throw new NotFoundException(`Review #${id} not found`);
    await this.recalculateProductRating(review.productId);
    return review;
  }

  async deleteReview(id: string) {
    const review = await this.reviewModel.findOneAndDelete({ id }).exec();
    if (!review) throw new NotFoundException(`Review #${id} not found`);
    await this.recalculateProductRating(review.productId);
    return { id };
  }

  private async recalculateProductRating(productId: string) {
    const reviews = await this.reviewModel.find({ productId, status: 'Approved' }).exec();
    const count = reviews.length;
    const avg = count > 0 ? Number((reviews.reduce((sum, r) => sum + r.rating, 0) / count).toFixed(1)) : 5.0;

    await this.productModel.findOneAndUpdate({ id: productId }, { rating: avg, reviewsCount: count }).exec();
  }
}
