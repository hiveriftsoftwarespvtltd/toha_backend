import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Cart, CartDocument } from './schemas/cart.schema';
import { Product, ProductDocument } from '../products/schemas/product.schema';
import { Coupon, CouponDocument } from '../coupons/schemas/coupon.schema';
import { StoreSettings, StoreSettingsDocument } from '../settings/schemas/settings.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { CouponType } from '../common/enums';
import { calculateDeliveryInclusivePricing } from '../common/utils/pricing.util';
import {
  evaluateCouponEligibilityForUser,
  isCouponUserRestricted,
} from '../coupons/coupon-eligibility.util';

@Injectable()
export class CartService {
  constructor(
    @InjectModel(Cart.name) private cartModel: Model<CartDocument>,
    @InjectModel(Product.name) private productModel: Model<ProductDocument>,
    @InjectModel(Coupon.name) private couponModel: Model<CouponDocument>,
    @InjectModel(StoreSettings.name) private settingsModel: Model<StoreSettingsDocument>,
    @Optional() @InjectModel(User.name) private userModel?: Model<UserDocument>,
  ) { }

  async getCart(userId: string) {
    let cart = await this.cartModel.findOne({ user: userId }).exec();
    if (!cart) {
      cart = new this.cartModel({ user: userId, items: [], couponCode: '', discountPercent: 0 });
      await cart.save();
    }

    return await this.calculateCartSummary(cart);
  }

  private normalizeSizeKey(size?: string): string {
    return String(size || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  private getAvailableStockForSize(product: ProductDocument, size: string): number {
    if (!product || product.isActive === false) return 0;

    const targetNorm = this.normalizeSizeKey(size);
    const hasExplicitSizes = Array.isArray(product.sizes) && product.sizes.length > 0;
    const inSizesList = hasExplicitSizes
      ? product.sizes.some((s) => this.normalizeSizeKey(s) === targetNorm)
      : false;

    if (hasExplicitSizes && !inSizesList) {
      return 0;
    }

    if (Array.isArray(product.sizeVariants) && product.sizeVariants.length > 0) {
      const matched = product.sizeVariants.find(
        (v: any) => this.normalizeSizeKey(v.size) === targetNorm,
      );
      if (matched) {
        if (matched.isAvailable === false) return 0;
        return Math.max(0, Math.floor(Number(matched.stock ?? 0)));
      }
      return hasExplicitSizes ? Math.max(0, Math.floor(Number(product.stock ?? 0))) : 0;
    }

    return Math.max(0, Math.floor(Number(product.stock ?? 0)));
  }

  async addItem(userId: string, itemData: { productId: string; size?: string; qty?: number; child1Size?: string; child2Size?: string }) {
    const product = await this.productModel.findOne({ id: itemData.productId }).exec();
    if (!product) {
      throw new NotFoundException(`Product #${itemData.productId} not found`);
    }

    let cart = await this.cartModel.findOne({ user: userId }).exec();
    if (!cart) {
      cart = new this.cartModel({ user: userId, items: [] });
    }

    const size = itemData.size || (product.sizes && product.sizes.length > 0 ? product.sizes[0] : 'Standard');
    const qty = itemData.qty && Number(itemData.qty) > 0 ? Math.floor(Number(itemData.qty)) : 1;

    const existingIndex = cart.items.findIndex(
      (i) => i.productId === itemData.productId && this.normalizeSizeKey(i.size) === this.normalizeSizeKey(size),
    );
    const existingQty = existingIndex > -1 ? cart.items[existingIndex].qty : 0;
    const availableStock = this.getAvailableStockForSize(product, size);

    if (availableStock <= 0) {
      throw new BadRequestException(`Sorry, size "${size}" of "${product.name}" is out of stock.`);
    }

    if (existingQty + qty > availableStock) {
      const msg =
        existingQty > 0
          ? `Only ${availableStock} unit(s) available for "${product.name}" (Size: ${size}). You already have ${existingQty} in your bag.`
          : `Only ${availableStock} unit(s) available for "${product.name}" (Size: ${size}).`;
      throw new BadRequestException(msg);
    }

    if (existingIndex > -1) {
      cart.items[existingIndex].qty += qty;
    } else {
      cart.items.push({
        product: product._id as any,
        productId: product.id,
        size,
        child1Size: itemData.child1Size || null,
        child2Size: itemData.child2Size || null,
        qty,
      });
    }

    await cart.save();
    return await this.calculateCartSummary(cart);
  }

  async updateItemQuantity(userId: string, productId: string, size: string, delta: number) {
    const cart = await this.cartModel.findOne({ user: userId }).exec();
    if (!cart) throw new NotFoundException('Cart not found');

    const index = cart.items.findIndex(
      (i) => i.productId === productId && this.normalizeSizeKey(i.size) === this.normalizeSizeKey(size),
    );
    if (index > -1) {
      const newQty = cart.items[index].qty + Number(delta || 0);
      if (newQty <= 0) {
        cart.items.splice(index, 1);
      } else {
        if (Number(delta) > 0) {
          const product = await this.productModel.findOne({ id: productId }).exec();
          if (!product) {
            throw new NotFoundException(`Product #${productId} not found`);
          }
          const availableStock = this.getAvailableStockForSize(product, cart.items[index].size || size);
          if (availableStock <= 0) {
            throw new BadRequestException(`Sorry, size "${size}" of "${product.name}" is out of stock.`);
          }
          if (newQty > availableStock) {
            throw new BadRequestException(
              `Only ${availableStock} unit(s) available for "${product.name}" (Size: ${size}).`,
            );
          }
        }
        cart.items[index].qty = newQty;
      }
      await cart.save();
    }

    return await this.calculateCartSummary(cart);
  }

  private resolveCanonicalSize(product: ProductDocument, requestedSize: string): string {
    const targetNorm = this.normalizeSizeKey(requestedSize);
    if (Array.isArray(product.sizeVariants)) {
      const matchedVar = product.sizeVariants.find(
        (v: any) => this.normalizeSizeKey(v.size) === targetNorm,
      );
      if (matchedVar?.size) return String(matchedVar.size);
    }
    if (Array.isArray(product.sizes)) {
      const matchedSz = product.sizes.find(
        (s) => this.normalizeSizeKey(s) === targetNorm,
      );
      if (matchedSz) return String(matchedSz);
    }
    return String(requestedSize || '').trim();
  }

  async updateItemSize(
    userId: string,
    productId: string,
    oldSize: string,
    newSize: string,
  ) {
    const cleanNewSize = String(newSize || '').trim();
    if (!cleanNewSize) {
      throw new BadRequestException('New size is required.');
    }

    const cart = await this.cartModel.findOne({ user: userId }).exec();
    if (!cart) throw new NotFoundException('Cart not found');

    const oldIndex = cart.items.findIndex(
      (i) =>
        i.productId === productId &&
        this.normalizeSizeKey(i.size) === this.normalizeSizeKey(oldSize),
    );
    if (oldIndex === -1) {
      throw new NotFoundException(`Item not found in bag for size "${oldSize}".`);
    }

    if (this.normalizeSizeKey(oldSize) === this.normalizeSizeKey(cleanNewSize)) {
      return await this.calculateCartSummary(cart);
    }

    const product = await this.productModel.findOne({ id: productId }).exec();
    if (!product) {
      throw new NotFoundException(`Product #${productId} not found`);
    }

    const canonicalNewSize = this.resolveCanonicalSize(product, cleanNewSize);
    const availableStock = this.getAvailableStockForSize(product, canonicalNewSize);
    if (availableStock <= 0) {
      throw new BadRequestException(
        `Sorry, size "${canonicalNewSize}" of "${product.name}" is out of stock.`,
      );
    }

    const existingTargetIndex = cart.items.findIndex(
      (i, idx) =>
        idx !== oldIndex &&
        i.productId === productId &&
        this.normalizeSizeKey(i.size) === this.normalizeSizeKey(canonicalNewSize),
    );

    const movingQty = Number(cart.items[oldIndex].qty || 1);
    const targetExistingQty =
      existingTargetIndex > -1 ? Number(cart.items[existingTargetIndex].qty || 0) : 0;
    const totalNeededQty = movingQty + targetExistingQty;

    if (totalNeededQty > availableStock) {
      throw new BadRequestException(
        existingTargetIndex > -1
          ? `Only ${availableStock} unit(s) available in size "${canonicalNewSize}" (you already have ${targetExistingQty} in bag).`
          : `Only ${availableStock} unit(s) available in size "${canonicalNewSize}".`,
      );
    }

    if (existingTargetIndex > -1) {
      cart.items[existingTargetIndex].qty = totalNeededQty;
      cart.items.splice(oldIndex, 1);
    } else {
      cart.items[oldIndex].size = canonicalNewSize;
    }

    await cart.save();
    return await this.calculateCartSummary(cart);
  }

  async removeItem(userId: string, productId: string, size: string) {
    const cart = await this.cartModel.findOne({ user: userId }).exec();
    if (!cart) throw new NotFoundException('Cart not found');

    cart.items = cart.items.filter((i) => !(i.productId === productId && i.size === size));
    await cart.save();

    return await this.calculateCartSummary(cart);
  }

  async clearCart(userId: string) {
    const cart = await this.cartModel.findOne({ user: userId }).exec();
    if (cart) {
      cart.items = [];
      cart.couponCode = '';
      cart.discountPercent = 0;
      await cart.save();
    }
    return await this.calculateCartSummary(cart);
  }

  async applyCoupon(userId: string, code: string) {
    if (!code || !code.trim()) {
      throw new BadRequestException('Please enter a valid coupon code');
    }

    const cleanCode = code.trim().toUpperCase();

    // 1. Search in DB coupons collection (case-insensitive)
    const coupon = await this.couponModel.findOne({
      code: new RegExp(`^${cleanCode}$`, 'i'),
      isActive: { $ne: false },
      status: { $ne: 'Inactive' },
    }).exec();

    if (!coupon) {
      throw new BadRequestException('Invalid or expired coupon code');
    }

    if (coupon.expiryDate && new Date(coupon.expiryDate) < new Date()) {
      throw new BadRequestException('This coupon code has expired');
    }

    if (coupon.usageLimit && Number(coupon.usedCount || 0) >= Number(coupon.usageLimit)) {
      throw new BadRequestException('This coupon usage limit has been reached');
    }

    if (isCouponUserRestricted(coupon)) {
      const user = this.userModel ? await this.userModel.findById(userId).exec() : null;
      const eligibility = evaluateCouponEligibilityForUser(coupon, {
        email: user?.email,
        phone: user?.phone,
      });
      if (!eligibility.eligible) {
        throw new BadRequestException(eligibility.reason);
      }
    }

    const isFixed = coupon.type === CouponType.FIXED || coupon.type === ('FIXED' as any) || (coupon as any).discountType === 'Fixed Amount';
    const dType = isFixed ? 'FIXED' : 'PERCENTAGE';
    return this.setCartCoupon(userId, coupon.code, dType, coupon.value);
  }

  private async setCartCoupon(userId: string, code: string, discountType: string, discountValue: number) {
    const cart = await this.cartModel.findOne({ user: userId }).exec();
    if (!cart) throw new NotFoundException('Cart not found');

    cart.couponCode = code;
    cart.discountType = discountType;
    cart.discountValue = discountValue;
    cart.discountPercent = discountType === 'PERCENTAGE' ? discountValue : 0;
    await cart.save();

    return await this.calculateCartSummary(cart);
  }

  async removeCoupon(userId: string) {
    const cart = await this.cartModel.findOne({ user: userId }).exec();
    if (cart) {
      cart.couponCode = '';
      cart.discountType = 'PERCENTAGE';
      cart.discountValue = 0;
      cart.discountPercent = 0;
      await cart.save();
    }
    return await this.calculateCartSummary(cart);
  }

  async calculateCartSummary(cart: CartDocument) {
    const populatedItems = await Promise.all(
      cart.items.map(async (item) => {
        const prod = await this.productModel.findOne({ id: item.productId }).exec();
        return {
          product: prod ? prod.toObject() : null,
          size: item.size,
          child1Size: item.child1Size,
          child2Size: item.child2Size,
          qty: item.qty,
        };
      }),
    );

    const validItems = populatedItems.filter((i) => i.product !== null);
    const settings = await this.settingsModel.findOne().lean().exec();

    const baseLineInputs = validItems.map((item) => {
      let unitPrice = item.product.price;
      if (Array.isArray(item.product.sizeVariants) && item.product.sizeVariants.length > 0) {
        const matched = item.product.sizeVariants.find(
          (v: any) => this.normalizeSizeKey(v.size) === this.normalizeSizeKey(item.size),
        );
        if (matched && matched.price) {
          unitPrice = matched.price;
        }
      }
      return { baseUnitPrice: unitPrice, qty: item.qty };
    });

    const pricing = calculateDeliveryInclusivePricing(baseLineInputs, {
      freeShippingThreshold: settings?.freeShippingThreshold,
      standardShippingFee: settings?.standardShippingFee,
    });

    const pricedItems = validItems.map((item, idx) => ({
      ...item,
      baseUnitPrice: pricing.items[idx].baseUnitPrice,
      deliveryShare: pricing.items[idx].deliveryShare,
      effectiveUnitPrice: pricing.items[idx].effectiveUnitPrice,
      effectiveLineTotal: pricing.items[idx].effectiveLineTotal,
    }));

    const subtotal = pricing.subtotal;
    const dType = cart.discountType || 'PERCENTAGE';
    const dVal = cart.discountValue || cart.discountPercent || 0;

    let discountAmount = 0;
    if (dType === 'FIXED' || dType === 'Fixed Amount') {
      discountAmount = Math.min(subtotal, dVal);
    } else {
      discountAmount = Math.round((subtotal * dVal) / 100);
    }

    const shippingFee = pricing.shippingFee;
    const total = Math.max(0, subtotal - discountAmount + shippingFee);
    const totalItems = validItems.reduce((sum, item) => sum + item.qty, 0);

    return {
      items: pricedItems,
      couponCode: cart.couponCode || '',
      discountType: dType,
      discountValue: dVal,
      discountPercent: dType === 'PERCENTAGE' ? dVal : 0,
      baseSubtotal: pricing.baseSubtotal,
      includedDeliveryCharge: pricing.includedDeliveryCharge,
      subtotal,
      discountAmount,
      shippingFee,
      total,
      totalItems,
      freeShippingThreshold: pricing.freeShippingThreshold,
      standardShippingFee: pricing.standardShippingFee,
    };
  }
}
