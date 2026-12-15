import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Coupon, CouponDocument } from './schemas/coupon.schema';
import { CouponType } from '../common/enums';
import {
  CustomerIdentityInput,
  evaluateCouponEligibilityForUser,
  parseAllowedEmails,
  parseAllowedPhones,
} from './coupon-eligibility.util';

@Injectable()
export class CouponsService {
  constructor(@InjectModel(Coupon.name) private couponModel: Model<CouponDocument>) {}

  async findAll() {
    return await this.couponModel.find().sort({ createdAt: -1 }).exec();
  }

  async findOne(id: string) {
    const coupon = await this.couponModel.findOne({ $or: [{ id }, { code: id.toUpperCase() }] }).exec();
    if (!coupon) throw new NotFoundException(`Coupon #${id} not found`);
    return coupon;
  }

  async create(data: any) {
    const code = data.code?.trim().toUpperCase();
    const existing = await this.couponModel.findOne({ code }).exec();
    if (existing) throw new BadRequestException(`Coupon with code "${code}" already exists`);

    let type = data.type || data.discountType || 'PERCENTAGE';
    if (type === 'Fixed Amount' || type === 'FIXED_AMOUNT') type = 'FIXED';
    if (type === 'Percentage') type = 'PERCENTAGE';
    if (type === 'Free Shipping') type = 'FREE_SHIPPING';

    const val = Number(data.value ?? data.discountValue ?? 0);
    const minOrder = Number(data.minimumOrderValue ?? data.minOrderValue ?? 0);
    const maxDiscount = Number(data.maximumDiscount ?? data.maxDiscount ?? 0);
    const limit = Number(data.usageLimit ?? 1000);
    const allowedUserEmails =
      data.isUserSpecific === false ? [] : parseAllowedEmails(data.allowedUserEmails);
    const allowedUserPhones =
      data.isUserSpecific === false ? [] : parseAllowedPhones(data.allowedUserPhones);
    const isUserSpecific =
      data.isUserSpecific === false
        ? false
        : Boolean(data.isUserSpecific) ||
          allowedUserEmails.length > 0 ||
          allowedUserPhones.length > 0;
    const assignedUserName = isUserSpecific
      ? String(data.assignedUserName || '').trim()
      : '';

    const created = new this.couponModel({
      id: `coup-${Date.now()}`,
      code,
      title: data.title || `${code} Discount Coupon`,
      type,
      discountType: data.discountType || (type === 'FIXED' ? 'Fixed Amount' : 'Percentage'),
      value: val,
      discountValue: val,
      minimumOrderValue: minOrder,
      minOrderValue: minOrder,
      maximumDiscount: Number.isFinite(maxDiscount) ? Math.max(0, maxDiscount) : 0,
      usageLimit: limit,
      usedCount: data.usedCount || 0,
      status: data.status || 'Active',
      isActive: data.isActive !== false,
      expiryDate: data.expiryDate ? new Date(data.expiryDate) : null,
      isUserSpecific,
      allowedUserEmails,
      allowedUserPhones,
      assignedUserName,
    });
    return await created.save();
  }

  async update(id: string, data: any) {
    const isMongoId = id.match(/^[0-9a-fA-F]{24}$/);
    const filterConditions: any[] = [{ id }, { code: id.toUpperCase() }];
    if (isMongoId) {
      filterConditions.push({ _id: id });
    }

    let type = data.type || data.discountType;
    if (type === 'Fixed Amount' || type === 'FIXED_AMOUNT') type = 'FIXED';
    if (type === 'Percentage') type = 'PERCENTAGE';
    if (type === 'Free Shipping') type = 'FREE_SHIPPING';

    const val = data.value ?? data.discountValue;
    const minOrder = data.minimumOrderValue ?? data.minOrderValue;
    const maxDiscount = data.maximumDiscount ?? data.maxDiscount;

    const updatePayload: any = { ...data };
    if (type) {
      updatePayload.type = type;
      updatePayload.discountType = data.discountType || (type === 'FIXED' ? 'Fixed Amount' : 'Percentage');
    }
    if (val !== undefined) {
      updatePayload.value = Number(val);
      updatePayload.discountValue = Number(val);
    }
    if (minOrder !== undefined) {
      updatePayload.minimumOrderValue = Number(minOrder);
      updatePayload.minOrderValue = Number(minOrder);
    }
    if (maxDiscount !== undefined) {
      const parsedMax = Number(maxDiscount);
      updatePayload.maximumDiscount = Number.isFinite(parsedMax) ? Math.max(0, parsedMax) : 0;
    }
    if (data.isUserSpecific === false) {
      updatePayload.isUserSpecific = false;
      updatePayload.allowedUserEmails = [];
      updatePayload.allowedUserPhones = [];
      updatePayload.assignedUserName = '';
    } else if (
      data.isUserSpecific !== undefined ||
      data.allowedUserEmails !== undefined ||
      data.allowedUserPhones !== undefined ||
      data.assignedUserName !== undefined
    ) {
      const normalizedEmails = parseAllowedEmails(data.allowedUserEmails);
      const normalizedPhones = parseAllowedPhones(data.allowedUserPhones);
      updatePayload.allowedUserEmails = normalizedEmails;
      updatePayload.allowedUserPhones = normalizedPhones;
      updatePayload.isUserSpecific =
        Boolean(data.isUserSpecific) ||
        normalizedEmails.length > 0 ||
        normalizedPhones.length > 0;
      if (data.assignedUserName !== undefined) {
        updatePayload.assignedUserName = String(data.assignedUserName || '').trim();
      }
    }

    const updated = await this.couponModel.findOneAndUpdate({ $or: filterConditions }, updatePayload, { new: true }).exec();
    if (!updated) throw new NotFoundException(`Coupon #${id} not found`);
    return updated;
  }

  async remove(id: string) {
    if (!id || id === 'undefined') {
      return { id };
    }
    const isMongoId = id.match(/^[0-9a-fA-F]{24}$/);
    const filterConditions: any[] = [{ id }, { code: id.toUpperCase() }];
    if (isMongoId) {
      filterConditions.push({ _id: id });
    }

    const deleted = await this.couponModel.findOneAndDelete({ $or: filterConditions }).exec();
    return { id: deleted?.id || id };
  }

  async validateCoupon(code: string, cartTotal: number, identity?: CustomerIdentityInput) {
    const cleanCode = String(code || '').trim().toUpperCase();
    const coupon = await this.couponModel
      .findOne({ code: cleanCode, isActive: { $ne: false }, status: { $ne: 'Inactive' } })
      .exec();

    if (!coupon) {
      throw new BadRequestException('Invalid or expired coupon code');
    }

    if (coupon.expiryDate && new Date(coupon.expiryDate) < new Date()) {
      throw new BadRequestException('This coupon code has expired');
    }

    if (coupon.usageLimit && Number(coupon.usedCount || 0) >= Number(coupon.usageLimit)) {
      throw new BadRequestException('This coupon usage limit has been reached');
    }

    const eligibility = evaluateCouponEligibilityForUser(coupon, identity);
    if (!eligibility.eligible) {
      throw new BadRequestException(eligibility.reason);
    }

    if (cartTotal < coupon.minimumOrderValue) {
      throw new BadRequestException(`Minimum cart total of ₹${coupon.minimumOrderValue} required for this coupon`);
    }

    const isFixed = coupon.type === CouponType.FIXED || (coupon as any).type === 'FIXED';
    const typeStr = isFixed ? 'FIXED' : 'PERCENTAGE';
    const msg = isFixed ? `₹${coupon.value} Discount applied!` : `${coupon.value}% Discount applied!`;

    return {
      valid: true,
      code: coupon.code,
      value: coupon.value,
      type: typeStr,
      maxDiscount: coupon.maximumDiscount,
      message: msg,
    };
  }
}
