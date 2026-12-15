import { Injectable, BadRequestException, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
import { Coupon, CouponDocument } from '../coupons/schemas/coupon.schema';
import { StoreSettings, StoreSettingsDocument } from '../settings/schemas/settings.schema';
import { Address, AddressDocument } from '../addresses/schemas/address.schema';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';
import { AuthService } from '../auth/auth.service';
import { PaymentStatus, CouponType } from '../common/enums';
import { isMockRazorpayConfig, verifyRazorpaySignature } from '../payments/razorpay.helper';
import {
  evaluateCouponEligibilityForUser,
  isCouponUserRestricted,
} from '../coupons/coupon-eligibility.util';

@Injectable()
export class MagicCheckoutService {
  private readonly logger = new Logger(MagicCheckoutService.name);
  private readonly recentOrderSubtotals = new Map<
    string,
    {
      subtotalPaise: number;
      payablePaise?: number;
      appliedCouponCode?: string;
      customerEmail?: string;
      customerPhone?: string;
      expiresAt: number;
    }
  >();

  constructor(
    private ordersService: OrdersService,
    private paymentsService: PaymentsService,
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
    @InjectModel(Coupon.name) private couponModel: Model<CouponDocument>,
    @Optional() @InjectModel(StoreSettings.name) private settingsModel?: Model<StoreSettingsDocument>,
    @Optional() private authService?: AuthService,
    @Optional() @InjectModel(Address.name) private addressModel?: Model<AddressDocument>,
  ) { }

  private async getShippingRules(): Promise<{
    freeShippingThreshold: number;
    standardShippingFee: number;
  }> {
    let settings: any = null;
    try {
      if (this.settingsModel) {
        settings = await this.settingsModel.findOne().lean().exec();
      }
    } catch (err: any) {
      this.logger.warn(`Could not load StoreSettings for shipping rules: ${err?.message || err}`);
    }

    const freeShippingThreshold =
      settings?.freeShippingThreshold !== undefined &&
      settings?.freeShippingThreshold !== null &&
      Number.isFinite(Number(settings.freeShippingThreshold))
        ? Math.max(0, Number(settings.freeShippingThreshold))
        : 1500;

    const standardShippingFee =
      settings?.standardShippingFee !== undefined &&
      settings?.standardShippingFee !== null &&
      Number.isFinite(Number(settings.standardShippingFee))
        ? Math.max(0, Number(settings.standardShippingFee))
        : 99;

    return { freeShippingThreshold, standardShippingFee };
  }

  private extractRazorpayOrderId(body: any, query?: any): string {
    const candidates = [
      body?.razorpay_order_id,
      query?.razorpay_order_id,
      body?.order?.id,
      body?.order_id,
      query?.order_id,
    ];
    for (const raw of candidates) {
      const val = String(raw || '').trim();
      if (val.startsWith('order_')) return val;
    }
    return String(body?.order_id || query?.order_id || '').trim();
  }

  private recordOrderSubtotal(
    orderId: string,
    receipt: string,
    subtotalPaise: number,
    payablePaise?: number,
    appliedCouponCode?: string,
    customerEmail?: string,
    customerPhone?: string,
  ) {
    if (!Number.isFinite(subtotalPaise) || subtotalPaise <= 0) return;
    const now = Date.now();
    if (this.recentOrderSubtotals.size > 500) {
      for (const [key, entry] of this.recentOrderSubtotals.entries()) {
        if (entry.expiresAt <= now) {
          this.recentOrderSubtotals.delete(key);
        }
      }
    }
    const payload = {
      subtotalPaise: Math.round(subtotalPaise),
      payablePaise:
        payablePaise && Number.isFinite(payablePaise) && payablePaise > 0
          ? Math.round(payablePaise)
          : Math.round(subtotalPaise),
      appliedCouponCode: String(appliedCouponCode || '').trim().toUpperCase(),
      customerEmail: String(customerEmail || '').trim(),
      customerPhone: String(customerPhone || '').trim(),
      expiresAt: now + 60 * 60 * 1000,
    };
    if (orderId) this.recentOrderSubtotals.set(orderId, payload);
    if (receipt) this.recentOrderSubtotals.set(receipt, payload);
  }

  private getCachedOrderContext(orderId: string, receiptId?: string) {
    const now = Date.now();
    for (const cacheKey of [orderId, receiptId]) {
      if (cacheKey) {
        const cached = this.recentOrderSubtotals.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          return cached;
        }
      }
    }
    return null;
  }

  private sumLineItemsPaise(items: any): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    return items.reduce((sum, li) => {
      const qty = Math.max(1, Number(li?.quantity ?? li?.qty ?? 1) || 1);
      const explicitAmount = Number(li?.amount);
      if (Number.isFinite(explicitAmount) && explicitAmount > 0) {
        return sum + Math.round(explicitAmount);
      }
      const unit = Number(li?.offer_price ?? li?.unit_price ?? li?.price ?? 0);
      return Number.isFinite(unit) && unit > 0 ? sum + Math.round(unit * qty) : sum;
    }, 0);
  }

  /**
   * 1. Shipping Serviceability API
   * Called by Razorpay Magic Checkout when a customer inputs or selects an address.
   * Evaluates address & order subtotal against StoreSettings shipping rules (Free at ₹1,500+, else ₹99).
   */
  async calculateShipping(body: any, query?: any) {
    this.logger.log(
      `Magic Checkout Shipping calculation requested: body=${JSON.stringify(body)} query=${JSON.stringify(query || {})}`,
    );
    const addresses = Array.isArray(body?.addresses) ? body.addresses : [];
    const orderId = this.extractRazorpayOrderId(body, query);
    const receiptId = String(body?.order_id || query?.order_id || '').trim();

    const { freeShippingThreshold, standardShippingFee } = await this.getShippingRules();
    const thresholdPaise = Math.round(freeShippingThreshold * 100);

    let cartSubtotalInPaise = 0;

    for (const cacheKey of [orderId, receiptId]) {
      if (cacheKey) {
        const cached = this.recentOrderSubtotals.get(cacheKey);
        if (cached && cached.expiresAt > Date.now() && cached.subtotalPaise > 0) {
          cartSubtotalInPaise = cached.subtotalPaise;
          break;
        }
      }
    }

    if (cartSubtotalInPaise <= 0 && orderId.startsWith('order_')) {
      const rzpOrder = await this.fetchRazorpayOrderSafe(orderId);
      if (rzpOrder) {
        const fromNotes = Number(rzpOrder?.notes?.cart_subtotal_paise) || 0;
        const fromOrder =
          Number(rzpOrder?.line_items_total) ||
          Number(rzpOrder?.amount) ||
          0;
        cartSubtotalInPaise = fromNotes > 0 ? fromNotes : fromOrder;
      }
    }

    if (cartSubtotalInPaise <= 0) {
      cartSubtotalInPaise =
        Number(body?.cart?.cart_total) ||
        Number(body?.order_amount) ||
        Number(body?.total_amount) ||
        Number(body?.amount) ||
        Number(query?.amount) ||
        this.sumLineItemsPaise(body?.line_items) ||
        this.sumLineItemsPaise(body?.cart?.items) ||
        0;
    }

    const shippingChargeInPaise =
      freeShippingThreshold > 0 && cartSubtotalInPaise < thresholdPaise
        ? Math.round(standardShippingFee * 100)
        : 0;
    const isFreeShipping = shippingChargeInPaise === 0;

    const evaluatedAddresses = addresses.map((addr: any, index: number) => {
      const rawPin = String(addr.zipcode || addr.postal_code || '').replace(/\s+/g, '');
      const isValidPin = /^\d{6}$/.test(rawPin);

      return {
        id: addr.id !== undefined ? addr.id : String(index),
        zipcode: addr.zipcode || '',
        state: addr.state || '',
        state_code: addr.state_code || addr.state || '',
        country: addr.country || 'IN',
        serviceable: isValidPin,
        cod: false,
        cod_amount: 0,
        shipping_methods: isValidPin
          ? [
            {
              id: 'standard_delivery',
              name: isFreeShipping ? 'Express Delivery' : 'Standard Delivery',
              description: isFreeShipping
                ? `Free Express Delivery on ₹${freeShippingThreshold.toLocaleString('en-IN')}+ orders (2-4 business days)`
                : `Free delivery on orders ₹${freeShippingThreshold.toLocaleString('en-IN')}+ (2-4 business days)`,
              serviceable: true,
              shipping_fee: shippingChargeInPaise,
              cod: false,
              cod_fee: 0,
              charge: shippingChargeInPaise,
              summary: isFreeShipping
                ? 'Free Express Delivery across India'
                : `Standard Delivery ₹${standardShippingFee} (Free at ₹${freeShippingThreshold.toLocaleString('en-IN')}+)`,
            },
          ]
          : [],
      };
    });

    return {
      addresses: evaluatedAddresses,
    };
  }

  /**
   * 2. Get Promotions API
   * Returns active coupons from Tohay Kids MongoDB to display inside Razorpay Magic Checkout.
   */
  private async fetchRazorpayOrderSafe(orderId: string): Promise<any | null> {
    if (!orderId) return null;
    const rzpClient = this.paymentsService.getRazorpayClient();
    if (!rzpClient || isMockRazorpayConfig(this.paymentsService.getKeyId())) {
      return null;
    }
    try {
      return await rzpClient.orders.fetch(orderId);
    } catch (err: any) {
      this.logger.warn(
        `Could not fetch Razorpay order ${orderId}: ${err?.message || err}`,
      );
      return null;
    }
  }

  private async resolveCustomerIdentity(
    body: any,
    orderId?: string,
    fetchedOrder?: any,
    cachedContext?: { customerEmail?: string; customerPhone?: string } | null,
  ): Promise<{ email: string; phone: string }> {
    let email =
      body?.email ||
      body?.customer_details?.email ||
      body?.customer?.email ||
      fetchedOrder?.customer_details?.email ||
      fetchedOrder?.notes?.customerEmail ||
      fetchedOrder?.notes?.customer_email ||
      cachedContext?.customerEmail ||
      '';
    let phone =
      body?.contact ||
      body?.phone ||
      body?.phone_number ||
      body?.customer_details?.contact ||
      body?.customer?.contact ||
      fetchedOrder?.customer_details?.contact ||
      fetchedOrder?.notes?.customerPhone ||
      fetchedOrder?.notes?.customer_phone ||
      cachedContext?.customerPhone ||
      '';

    if ((!email || !phone) && orderId && !fetchedOrder) {
      const rzpOrder = await this.fetchRazorpayOrderSafe(orderId);
      if (rzpOrder) {
        email =
          email ||
          rzpOrder?.customer_details?.email ||
          rzpOrder?.notes?.customerEmail ||
          rzpOrder?.notes?.customer_email ||
          '';
        phone =
          phone ||
          rzpOrder?.customer_details?.contact ||
          rzpOrder?.notes?.customerPhone ||
          rzpOrder?.notes?.customer_phone ||
          '';
      }
    }

    return {
      email: String(email || '').trim(),
      phone: String(phone || '').trim(),
    };
  }

  async getPromotions(body: any) {
    this.logger.log(`Magic Checkout Get Promotions requested: ${JSON.stringify(body)}`);
    try {
      const orderId = this.extractRazorpayOrderId(body);
      const receiptId = String(body?.order_id || '').trim();
      const cachedContext = this.getCachedOrderContext(orderId, receiptId);

      let fetchedOrder: any = null;
      if (orderId.startsWith('order_')) {
        fetchedOrder = await this.fetchRazorpayOrderSafe(orderId);
      }

      const appliedStorefrontCoupon = String(
        cachedContext?.appliedCouponCode || fetchedOrder?.notes?.couponCode || '',
      )
        .trim()
        .toUpperCase();
      if (appliedStorefrontCoupon) {
        return { promotions: [] };
      }

      const now = new Date();
      const coupons = await this.couponModel
        .find({
          status: { $ne: 'Inactive' },
          isActive: { $ne: false },
        })
        .exec();

      const validCoupons = coupons.filter(
        (c) =>
          (!c.expiryDate || new Date(c.expiryDate) >= now) &&
          (!c.usageLimit || Number(c.usedCount || 0) < Number(c.usageLimit)),
      );

      // Show user-specific coupons ONLY to the assigned user (when their phone/email matches)
      // and keep them hidden from everyone else.
      const hasRestrictedCoupons = validCoupons.some((c) => isCouponUserRestricted(c));
      const identity = hasRestrictedCoupons
        ? await this.resolveCustomerIdentity(body, orderId, fetchedOrder, cachedContext)
        : { email: '', phone: '' };

      const visibleCoupons = validCoupons.filter(
        (c) => evaluateCouponEligibilityForUser(c, identity).eligible,
      );

      const promotions = visibleCoupons.map((c) => {
        const isPercent =
          c.type === CouponType.PERCENTAGE ||
          String(c.type).toUpperCase().includes('PERCENT');

        return {
          code: c.code,
          title: c.title || `${c.code} Discount Offer`,
          description: isPercent
            ? `Get ${c.value}% discount on orders above ₹${c.minimumOrderValue || 0}`
            : `Save flat ₹${c.value} on orders above ₹${c.minimumOrderValue || 0}`,
          discount_type: isPercent ? 'percentage' : 'flat',
          discount_value: Number(c.value) || 0,
          minimum_cart_value: Math.round((Number(c.minimumOrderValue) || 0) * 100), // in paise
        };
      });

      return {
        promotions,
      };
    } catch (err) {
      this.logger.error('Failed to get promotions:', err);
      return { promotions: [] };
    }
  }

  async applyPromotion(body: any) {
    this.logger.log(`Magic Checkout Apply Promotion requested: ${JSON.stringify(body)}`);
    const code = String(body?.code || body?.promotion_code || '').trim().toUpperCase();
    const orderId = this.extractRazorpayOrderId(body);
    const receiptId = String(body?.order_id || '').trim();
    const cachedContext = this.getCachedOrderContext(orderId, receiptId);

    if (!code) {
      return {
        failure_code: 'INVALID_PROMOTION',
        failure_reason: 'Please enter a valid coupon code.',
      };
    }

    let cartTotalInPaise =
      Number(body?.cart?.cart_total) ||
      Number(body?.order_amount) ||
      Number(body?.total_amount) ||
      Number(body?.amount) ||
      this.sumLineItemsPaise(body?.line_items) ||
      this.sumLineItemsPaise(body?.cart?.items) ||
      0;

    let fetchedOrder: any = null;
    if (orderId.startsWith('order_')) {
      fetchedOrder = await this.fetchRazorpayOrderSafe(orderId);
    }

    const appliedStorefrontCoupon = String(
      cachedContext?.appliedCouponCode || fetchedOrder?.notes?.couponCode || '',
    )
      .trim()
      .toUpperCase();
    if (appliedStorefrontCoupon) {
      return {
        failure_code: 'INVALID_PROMOTION',
        failure_reason: `Coupon "${appliedStorefrontCoupon}" is already applied to your bag.`,
      };
    }

    if (cartTotalInPaise <= 0 && cachedContext) {
      cartTotalInPaise = Number(cachedContext.payablePaise || cachedContext.subtotalPaise || 0);
    }

    if (cartTotalInPaise <= 0 && fetchedOrder) {
      cartTotalInPaise =
        Number(fetchedOrder?.line_items_total) ||
        Number(fetchedOrder?.amount) ||
        Number(fetchedOrder?.notes?.cart_subtotal_paise) ||
        0;
    }

    const minOrderCheckPaise = Math.max(
      cartTotalInPaise,
      Number(fetchedOrder?.notes?.cart_subtotal_paise) || 0,
      Number(cachedContext?.subtotalPaise) || 0,
    );

    const coupon = await this.couponModel
      .findOne({
        code,
        status: { $ne: 'Inactive' },
        isActive: { $ne: false },
      })
      .exec();

    if (!coupon || (coupon.expiryDate && new Date(coupon.expiryDate) < new Date())) {
      return {
        failure_code: 'INVALID_PROMOTION',
        failure_reason: `Coupon code "${code}" is invalid or expired.`,
      };
    }

    if (coupon.usageLimit && Number(coupon.usedCount || 0) >= Number(coupon.usageLimit)) {
      return {
        failure_code: 'INVALID_PROMOTION',
        failure_reason: `Coupon code "${coupon.code}" usage limit has been reached.`,
      };
    }

    if (isCouponUserRestricted(coupon)) {
      const identity = await this.resolveCustomerIdentity(
        body,
        orderId,
        fetchedOrder,
        cachedContext,
      );
      const eligibility = evaluateCouponEligibilityForUser(coupon, identity);
      if (!eligibility.eligible) {
        return {
          failure_code: eligibility.missingIdentity ? 'LOGIN_REQUIRED' : 'INVALID_PROMOTION',
          failure_reason: eligibility.reason,
        };
      }
    }

    const minCartValueInPaise = Math.round((Number(coupon.minimumOrderValue) || 0) * 100);
    if (minCartValueInPaise > 0 && minOrderCheckPaise < minCartValueInPaise) {
      return {
        failure_code: 'REQUIREMENT_NOT_MET',
        failure_reason: `Minimum cart value of ₹${coupon.minimumOrderValue} is required for coupon "${coupon.code}".`,
      };
    }

    const isPercent =
      coupon.type === CouponType.PERCENTAGE ||
      String(coupon.type).toUpperCase().includes('PERCENT');

    let discountInPaise = 0;
    if (isPercent) {
      discountInPaise = Math.round((cartTotalInPaise * Number(coupon.value)) / 100);
      if (coupon.maximumDiscount && Number(coupon.maximumDiscount) > 0) {
        discountInPaise = Math.min(
          discountInPaise,
          Math.round(Number(coupon.maximumDiscount) * 100),
        );
      }
    } else {
      discountInPaise = Math.round(Number(coupon.value) * 100);
    }

    if (cartTotalInPaise > 0) {
      discountInPaise = Math.min(discountInPaise, cartTotalInPaise);
    }

    const description =
      coupon.description ||
      coupon.title ||
      (isPercent
        ? `Get ${coupon.value}% off on orders above ₹${coupon.minimumOrderValue || 0}`
        : `Flat ₹${coupon.value} off on orders above ₹${coupon.minimumOrderValue || 0}`);

    return {
      promotion: {
        reference_id: String((coupon as any)._id || coupon.code),
        type: 'coupon',
        code: coupon.code,
        value: Math.max(0, Math.round(discountInPaise)),
        value_type: 'fixed_amount',
        description,
      },
    };
  }

  /**
   * 4. Create Razorpay Order for Magic Checkout
   */
  async createMagicOrder(payload: {
    amount: number; // in Rupees
    receipt?: string;
    notes?: Record<string, string>;
    line_items?: any[];
  }) {
    if (Array.isArray(payload.line_items) && payload.line_items.length > 0) {
      await this.ordersService.validateStockForItems(
        payload.line_items.map((li) => ({
          productId: li.sku || li.productId,
          size: li.variant_id || li.size || 'Standard',
          qty: li.quantity || li.qty || 1,
        })),
      );
    }

    const receipt = payload.receipt || `magic_${Date.now()}`;
    const orderResult = await this.paymentsService.createRazorpayOrder(
      payload.amount,
      receipt,
      payload.notes,
      payload.line_items,
    );

    const createdOrderId = String((orderResult as any)?.id || '').trim();
    const cachedSubtotalPaise =
      Number(payload.notes?.cart_subtotal_paise) ||
      Math.round((Number(payload.amount) || 0) * 100);
    const cachedPayablePaise = Math.round((Number(payload.amount) || 0) * 100);
    const appliedCouponCode = String(payload.notes?.couponCode || '').trim().toUpperCase();
    const customerEmail = String(
      payload.notes?.customer_email || payload.notes?.customerEmail || '',
    ).trim();
    const customerPhone = String(
      payload.notes?.customer_phone || payload.notes?.customerPhone || '',
    ).trim();
    this.recordOrderSubtotal(
      createdOrderId,
      receipt,
      cachedSubtotalPaise,
      cachedPayablePaise,
      appliedCouponCode,
      customerEmail,
      customerPhone,
    );

    return orderResult;
  }

  private async resolveMagicAuthAndSaveAddress(params: {
    validUserId: string;
    isMockMode: boolean;
    rzpOrder: any;
    rzpPayment: any;
    payloadAddr: any;
    mergedAddress: any;
  }): Promise<{
    resolvedUserId: string;
    auth: { user: any; accessToken: string } | null;
  }> {
    const rzpCustomer = params.rzpOrder?.customer_details || {};
    const rzpShip = rzpCustomer?.shipping_address || {};

    // In live mode, trust ONLY Razorpay server-verified contact/email/name for issuing an auth session.
    // Prefer the OTP-verified buyer contact (customer_details.contact / payment.contact) over shipping recipient phone.
    const verifiedPhone = params.isMockMode
      ? rzpCustomer.contact || params.rzpPayment?.contact || rzpShip.contact || params.payloadAddr?.phone || ''
      : rzpCustomer.contact || params.rzpPayment?.contact || rzpShip.contact || '';

    const verifiedEmail = params.isMockMode
      ? rzpCustomer.email || params.rzpPayment?.email || params.payloadAddr?.email || ''
      : rzpCustomer.email || params.rzpPayment?.email || '';

    const verifiedName =
      rzpShip.name ||
      rzpCustomer.name ||
      params.payloadAddr?.name ||
      params.mergedAddress?.name ||
      '';

    let resolvedUserId = params.validUserId;
    let auth: { user: any; accessToken: string } | null = null;

    if (!resolvedUserId && verifiedPhone && typeof this.authService?.findOrCreateCustomerFromVerifiedPhone === 'function') {
      try {
        const session = await this.authService.findOrCreateCustomerFromVerifiedPhone({
          phone: verifiedPhone,
          email: verifiedEmail,
          name: verifiedName,
        });
        if (session?.user && session?.accessToken) {
          resolvedUserId = String(session.user._id || session.user.id || '');
          auth = {
            user: session.user,
            accessToken: session.accessToken,
          };
        }
      } catch (err: any) {
        this.logger.warn(`Magic Checkout auto-login skipped: ${err?.message || err}`);
      }
    }

    if (
      resolvedUserId &&
      this.addressModel &&
      params.mergedAddress?.flat &&
      params.mergedAddress?.city &&
      params.mergedAddress?.pincode
    ) {
      try {
        const existingCount = await this.addressModel.countDocuments({ user: resolvedUserId }).exec();
        const duplicateAddr = await this.addressModel
          .findOne({
            user: resolvedUserId,
            pincode: String(params.mergedAddress.pincode).trim(),
            flat: String(params.mergedAddress.flat).trim(),
          })
          .exec();

        if (!duplicateAddr) {
          await new this.addressModel({
            user: resolvedUserId,
            type: 'Home',
            name: String(params.mergedAddress.name || 'Customer').trim(),
            phone: String(params.mergedAddress.phone || verifiedPhone || '').trim() || '+910000000000',
            flat: String(params.mergedAddress.flat).trim(),
            street: String(params.mergedAddress.street || params.mergedAddress.city).trim(),
            city: String(params.mergedAddress.city).trim(),
            state: String(params.mergedAddress.state || 'India').trim(),
            pincode: String(params.mergedAddress.pincode).trim(),
            country: 'India',
            isDefault: existingCount === 0,
          }).save();
        }
      } catch (err: any) {
        this.logger.warn(`Could not save Magic Checkout shipping address: ${err?.message || err}`);
      }
    }

    return { resolvedUserId, auth };
  }

  /**
   * 5. Verify Payment & Create MongoDB Order
   * Verifies HMAC-SHA256 signature, enriches address from Razorpay Magic Checkout customer_details,
   * auto-authenticates guest customers using their Razorpay-verified mobile number,
   * and idempotently records Order & Payment in DB.
   */
  async verifyMagicPayment(data: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    orderPayload: any;
    userId?: string;
  }) {
    const keyId = this.paymentsService.getKeyId();
    const keySecret = this.paymentsService.getKeySecret();
    const isMockMode = isMockRazorpayConfig(keyId);

    const isValid = verifyRazorpaySignature({
      orderId: data.razorpay_order_id,
      paymentId: data.razorpay_payment_id,
      signature: data.razorpay_signature,
      keySecret,
      allowSimulated: isMockMode,
    });

    if (!isValid) {
      throw new BadRequestException('Invalid Razorpay signature validation.');
    }

    const validUserId =
      data.userId && /^[a-f\d]{24}$/i.test(String(data.userId))
        ? String(data.userId)
        : '';

    const rzpClient = this.paymentsService.getRazorpayClient();
    const fetchRazorpayOrderAndPayment = async () => {
      let rzpOrder: any = null;
      let rzpPayment: any = null;
      if (rzpClient && !isMockMode) {
        try {
          [rzpOrder, rzpPayment] = await Promise.all([
            rzpClient.orders.fetch(data.razorpay_order_id).catch(() => null),
            rzpClient.payments.fetch(data.razorpay_payment_id).catch(() => null),
          ]);
        } catch (err: any) {
          this.logger.warn(`Could not fetch Razorpay details during verify: ${err?.message || err}`);
        }
      }
      return { rzpOrder, rzpPayment };
    };

    // Idempotency check: avoid creating duplicate orders if verified twice or via webhook
    const existingOrder = await this.orderModel
      .findOne({
        $or: [
          { razorpayOrderId: data.razorpay_order_id },
          { razorpayPaymentId: data.razorpay_payment_id },
        ],
      })
      .exec();

    if (existingOrder) {
      let auth: { user: any; accessToken: string } | null = null;
      if (!validUserId) {
        const { rzpOrder, rzpPayment } = await fetchRazorpayOrderAndPayment();
        const sessionRes = await this.resolveMagicAuthAndSaveAddress({
          validUserId: '',
          isMockMode,
          rzpOrder,
          rzpPayment,
          payloadAddr: data.orderPayload?.shippingAddress || {},
          mergedAddress: existingOrder.shippingAddress || {},
        });
        auth = sessionRes.auth;
        if (sessionRes.resolvedUserId && !existingOrder.user) {
          existingOrder.user = sessionRes.resolvedUserId as any;
          await existingOrder.save().catch(() => {});
        }
      }

      return {
        success: true,
        orderCreated: true,
        order: existingOrder,
        paymentId: data.razorpay_payment_id,
        orderId: data.razorpay_order_id,
        auth,
      };
    }

    // Enrich customer & shipping address from Razorpay Magic Checkout order/payment details
    const { rzpOrder, rzpPayment } = await fetchRazorpayOrderAndPayment();

    const rzpCustomer = rzpOrder?.customer_details || {};
    const rzpShip = rzpCustomer?.shipping_address || {};

    let createdOrder: any = null;
    let orderError: string | null = null;
    let auth: { user: any; accessToken: string } | null = null;

    if (data.orderPayload) {
      const payloadAddr = data.orderPayload.shippingAddress || {};
      const mergedAddress = {
        name:
          rzpShip.name ||
          rzpCustomer.name ||
          payloadAddr.name ||
          'Valued Customer',
        email:
          rzpCustomer.email ||
          rzpPayment?.email ||
          payloadAddr.email ||
          'parent@tohaykids.com',
        phone:
          rzpShip.contact ||
          rzpCustomer.contact ||
          rzpPayment?.contact ||
          payloadAddr.phone ||
          '',
        flat: rzpShip.line1 || payloadAddr.flat || '',
        street: rzpShip.line2 || payloadAddr.street || '',
        city: rzpShip.city || payloadAddr.city || '',
        state: rzpShip.state || payloadAddr.state || '',
        pincode: rzpShip.zipcode || payloadAddr.pincode || '',
      };

      const sessionRes = await this.resolveMagicAuthAndSaveAddress({
        validUserId,
        isMockMode,
        rzpOrder,
        rzpPayment,
        payloadAddr,
        mergedAddress,
      });
      const resolvedUserId = sessionRes.resolvedUserId;
      auth = sessionRes.auth;

      const amountPaidRupees = rzpPayment?.amount
        ? Math.round(Number(rzpPayment.amount) / 100)
        : Number(data.orderPayload.totalAmount) || 0;

      const orderAmountRupees = rzpOrder?.amount
        ? Math.round(Number(rzpOrder.amount) / 100)
        : Number(data.orderPayload.totalAmount) || amountPaidRupees;

      const shippingRupees =
        Number(data.orderPayload.shipping) ||
        (rzpOrder?.shipping_fee ? Math.round(Number(rzpOrder.shipping_fee) / 100) : 0);

      const subtotalRupees =
        Number(data.orderPayload.subtotal) ||
        (rzpOrder?.line_items_total
          ? Math.round(Number(rzpOrder.line_items_total) / 100)
          : orderAmountRupees);

      const expectedGrossRupees = subtotalRupees + shippingRupees;
      const existingDiscount = Number(data.orderPayload.discount) || 0;
      const inferredMagicCouponDiscount =
        amountPaidRupees > 0 && expectedGrossRupees > amountPaidRupees
          ? Math.max(existingDiscount, expectedGrossRupees - amountPaidRupees)
          : existingDiscount;

      try {
        const enrichedPayload = {
          ...data.orderPayload,
          discount: inferredMagicCouponDiscount,
          shipping: shippingRupees,
          totalAmount: amountPaidRupees || data.orderPayload.totalAmount,
          paymentMethod: 'Razorpay Magic Checkout',
          paymentStatus: PaymentStatus.PAID,
          razorpayOrderId: data.razorpay_order_id,
          razorpayPaymentId: data.razorpay_payment_id,
          shippingAddress: mergedAddress,
        };

        createdOrder = await this.ordersService.createOrder(resolvedUserId, enrichedPayload);

        await this.paymentsService.recordPaymentTransaction({
          orderId: createdOrder.id,
          customerName: createdOrder.customerName,
          amount: createdOrder.totalAmount,
          method: 'Razorpay Magic Checkout',
          status: PaymentStatus.PAID,
          gatewayTxnId: data.razorpay_payment_id,
        });
      } catch (err: any) {
        orderError = err?.message || 'Failed to save order in database';
        this.logger.error('Failed to create order in database after verified payment:', err);

        // Always record the verified payment so transaction history is never lost
        await this.paymentsService.recordPaymentTransaction({
          orderId: data.razorpay_order_id,
          customerName: mergedAddress.name,
          amount: amountPaidRupees,
          method: 'Razorpay Magic Checkout',
          status: PaymentStatus.PAID,
          gatewayTxnId: data.razorpay_payment_id,
        });
      }
    }

    return {
      success: true,
      orderCreated: Boolean(createdOrder),
      orderError,
      order: createdOrder,
      paymentId: data.razorpay_payment_id,
      orderId: data.razorpay_order_id,
      auth,
    };
  }
}
