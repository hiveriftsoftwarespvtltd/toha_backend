import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Order, OrderDocument } from '../orders/schemas/order.schema';
import { Coupon, CouponDocument } from '../coupons/schemas/coupon.schema';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';
import { PaymentStatus, CouponType } from '../common/enums';
import { isMockRazorpayConfig, verifyRazorpaySignature } from '../payments/razorpay.helper';

@Injectable()
export class MagicCheckoutService {
  private readonly logger = new Logger(MagicCheckoutService.name);

  constructor(
    private ordersService: OrdersService,
    private paymentsService: PaymentsService,
    @InjectModel(Order.name) private orderModel: Model<OrderDocument>,
    @InjectModel(Coupon.name) private couponModel: Model<CouponDocument>,
  ) { }

  /**
   * 1. Shipping Serviceability API
   * Called by Razorpay Magic Checkout when a customer inputs or selects an address.
   * Evaluates address against Tohay Kids shipping rules (Free above ₹1,499, else ₹99).
   */
  async calculateShipping(body: any) {
    this.logger.log(`Magic Checkout Shipping calculation requested: ${JSON.stringify(body)}`);
    const addresses = Array.isArray(body?.addresses) ? body.addresses : [];
    const orderId = body?.order_id || '';

    let cartTotalInPaise = 0;
    const rzpClient = this.paymentsService.getRazorpayClient();
    if (orderId && rzpClient && !isMockRazorpayConfig(this.paymentsService.getKeyId())) {
      try {
        const rzpOrder = await rzpClient.orders.fetch(orderId);
        cartTotalInPaise = Number(rzpOrder?.amount) || 0;
      } catch (err: any) {
        this.logger.warn(`Could not fetch order ${orderId} from Razorpay: ${err?.message}`);
      }
    }

    // Delivery charges are already automatically included in product pricing,
    // so Magic Checkout must not add a separate shipping charge.
    const shippingChargeInPaise = 0;

    const evaluatedAddresses = addresses.map((addr: any, index: number) => {
      const rawPin = String(addr.zipcode || '').trim();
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
              name: 'Express Delivery (Included)',
              description: 'Delivery in 2-4 business days across India',
              serviceable: true,
              shipping_fee: shippingChargeInPaise,
              cod: false,
              cod_fee: 0,
              charge: shippingChargeInPaise,
              summary: 'Delivery in 2-4 business days across India',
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
  async getPromotions(body: any) {
    this.logger.log(`Magic Checkout Get Promotions requested: ${JSON.stringify(body)}`);
    try {
      const now = new Date();
      const coupons = await this.couponModel
        .find({
          status: { $ne: 'Inactive' },
          isActive: { $ne: false },
        })
        .exec();

      const validCoupons = coupons.filter(
        (c) => !c.expiryDate || new Date(c.expiryDate) >= now,
      );

      const promotions = validCoupons.map((c) => {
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

  /**
   * 3. Apply Promotions API
   * Validates promo code entered/selected by customer in Magic Checkout and calculates discount.
   */
  async applyPromotion(body: any) {
    this.logger.log(`Magic Checkout Apply Promotion requested: ${JSON.stringify(body)}`);
    const code = String(body?.promotion_code || '').trim().toUpperCase();
    const cartTotalInPaise = Number(body?.cart?.cart_total) || 0;

    const coupon = await this.couponModel
      .findOne({
        code,
        status: { $ne: 'Inactive' },
        isActive: { $ne: false },
      })
      .exec();

    if (!coupon || (coupon.expiryDate && new Date(coupon.expiryDate) < new Date())) {
      return {
        success: false,
        error: {
          code: 'INVALID_COUPON',
          message: `Coupon code "${code}" is invalid or expired.`,
        },
      };
    }

    const minCartValueInPaise = Math.round((Number(coupon.minimumOrderValue) || 0) * 100);
    if (cartTotalInPaise < minCartValueInPaise) {
      return {
        success: false,
        error: {
          code: 'MINIMUM_CART_VALUE_NOT_MET',
          message: `This coupon requires a minimum cart value of ₹${coupon.minimumOrderValue}.`,
        },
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

    discountInPaise = Math.min(discountInPaise, cartTotalInPaise);
    const finalCartTotalInPaise = Math.max(0, cartTotalInPaise - discountInPaise);

    return {
      success: true,
      promotion_code: coupon.code,
      discount_amount: discountInPaise,
      final_cart_total: finalCartTotalInPaise,
      message: `Coupon "${coupon.code}" applied successfully!`,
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
    return await this.paymentsService.createRazorpayOrder(
      payload.amount,
      receipt,
      payload.notes,
      payload.line_items,
    );
  }

  /**
   * 5. Verify Payment & Create MongoDB Order
   * Verifies HMAC-SHA256 signature, enriches address from Razorpay Magic Checkout customer_details,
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

    const isValid = verifyRazorpaySignature({
      orderId: data.razorpay_order_id,
      paymentId: data.razorpay_payment_id,
      signature: data.razorpay_signature,
      keySecret,
      allowSimulated: isMockRazorpayConfig(keyId),
    });

    if (!isValid) {
      throw new BadRequestException('Invalid Razorpay signature validation.');
    }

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
      return {
        success: true,
        orderCreated: true,
        order: existingOrder,
        paymentId: data.razorpay_payment_id,
        orderId: data.razorpay_order_id,
      };
    }

    // Enrich customer & shipping address from Razorpay Magic Checkout order/payment details
    const rzpClient = this.paymentsService.getRazorpayClient();
    let rzpOrder: any = null;
    let rzpPayment: any = null;
    if (rzpClient && !isMockRazorpayConfig(keyId)) {
      try {
        [rzpOrder, rzpPayment] = await Promise.all([
          rzpClient.orders.fetch(data.razorpay_order_id).catch(() => null),
          rzpClient.payments.fetch(data.razorpay_payment_id).catch(() => null),
        ]);
      } catch (err: any) {
        this.logger.warn(`Could not fetch Razorpay details during verify: ${err?.message || err}`);
      }
    }

    const rzpCustomer = rzpOrder?.customer_details || {};
    const rzpShip = rzpCustomer?.shipping_address || {};

    let createdOrder: any = null;
    let orderError: string | null = null;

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

      const validUserId =
        data.userId && /^[a-f\d]{24}$/i.test(String(data.userId))
          ? String(data.userId)
          : '';

      const amountPaidRupees = rzpPayment?.amount
        ? Math.round(Number(rzpPayment.amount) / 100)
        : Number(data.orderPayload.totalAmount) || 0;

      try {
        const enrichedPayload = {
          ...data.orderPayload,
          totalAmount: amountPaidRupees || data.orderPayload.totalAmount,
          paymentMethod: 'Razorpay Magic Checkout',
          paymentStatus: PaymentStatus.PAID,
          razorpayOrderId: data.razorpay_order_id,
          razorpayPaymentId: data.razorpay_payment_id,
          shippingAddress: mergedAddress,
        };

        createdOrder = await this.ordersService.createOrder(validUserId, enrichedPayload);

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
    };
  }
}
