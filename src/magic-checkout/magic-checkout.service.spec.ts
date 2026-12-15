import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { CouponType } from '../common/enums';
import { MagicCheckoutService } from './magic-checkout.service';

describe('MagicCheckoutService Coupon Apply Contract', () => {
  const createService = (coupons: any[], fetchedOrderAmount = 150400) => {
    const paymentsServiceMock: any = {
      getKeyId: () => 'rzp_live_test123',
      getRazorpayClient: () => ({
        orders: {
          fetch: async () => ({ amount: fetchedOrderAmount }),
        },
      }),
    };
    const couponModelMock: any = {
      find: () => ({
        exec: async () =>
          coupons.filter((c) => c.status !== 'Inactive' && c.isActive !== false),
      }),
      findOne: (filter: any) => ({
        exec: async () =>
          coupons.find(
            (c) =>
              c.code === filter.code &&
              c.status !== 'Inactive' &&
              c.isActive !== false,
          ) || null,
      }),
    };
    return new MagicCheckoutService(
      {} as any,
      paymentsServiceMock,
      {} as any,
      couponModelMock,
    );
  };

  it('returns Razorpay { promotion } payload when body.code + order_id are sent (fetching amount from Razorpay order)', async () => {
    const service = createService(
      [
        {
          _id: 'coupon-1',
          code: 'TEST11111111',
          title: 'TEST11111111 Discount Coupon',
          type: CouponType.PERCENTAGE,
          value: 15,
          minimumOrderValue: 1499,
          maximumDiscount: 1000,
          status: 'Active',
          isActive: true,
        },
      ],
      150400, // ₹1504 fetched from Razorpay order_id
    );

    const res: any = await service.applyPromotion({
      order_id: 'order_live_abc',
      code: 'TEST11111111',
      contact: '+919876543210',
    });

    assert.ok(res.promotion);
    assert.equal(res.promotion.reference_id, 'coupon-1');
    assert.equal(res.promotion.type, 'coupon');
    assert.equal(res.promotion.code, 'TEST11111111');
    assert.equal(res.promotion.value_type, 'fixed_amount');
    assert.equal(res.promotion.value, 22560); // 15% of 150400 paise = 22560 paise
  });

  it('caps percentage discount by maximumDiscount and returns REQUIREMENT_NOT_MET below minimumOrderValue', async () => {
    const service = createService(
      [
        {
          _id: 'coupon-2',
          code: 'TOHAYVALUE',
          title: 'TOHAYVALUE Discount Coupon',
          type: CouponType.PERCENTAGE,
          value: 90,
          minimumOrderValue: 1499,
          maximumDiscount: 1000,
          status: 'Active',
          isActive: true,
        },
      ],
      150400,
    );

    const capped: any = await service.applyPromotion({
      order_id: 'order_live_abc',
      code: 'TOHAYVALUE',
    });
    assert.equal(capped.promotion.value, 100000); // capped at ₹1000 = 100000 paise
    assert.equal(capped.promotion.value_type, 'fixed_amount');

    const lowCartService = createService(
      [
        {
          _id: 'coupon-2',
          code: 'TOHAYVALUE',
          type: CouponType.PERCENTAGE,
          value: 90,
          minimumOrderValue: 1499,
          maximumDiscount: 1000,
          status: 'Active',
          isActive: true,
        },
      ],
      99900, // ₹999 < ₹1499
    );

    const failLow: any = await lowCartService.applyPromotion({
      order_id: 'order_low',
      code: 'TOHAYVALUE',
    });
    assert.equal(failLow.failure_code, 'REQUIREMENT_NOT_MET');
  });

  it('returns INVALID_PROMOTION for unknown or expired coupon code', async () => {
    const service = createService([], 150400);
    const res: any = await service.applyPromotion({
      order_id: 'order_live_abc',
      code: 'NOPE999',
    });
    assert.equal(res.failure_code, 'INVALID_PROMOTION');
  });

  it('shows dedicated user coupons ONLY to the assigned user in getPromotions and restricts applyPromotion', async () => {
    const service = createService(
      [
        {
          _id: 'coupon-public',
          code: 'ALL10',
          title: 'Public 10% Off',
          type: CouponType.PERCENTAGE,
          value: 10,
          minimumOrderValue: 500,
          status: 'Active',
          isActive: true,
        },
        {
          _id: 'coupon-vip',
          code: 'VIPNEELAM',
          title: 'VIP Coupon',
          type: CouponType.FIXED,
          value: 250,
          minimumOrderValue: 1000,
          status: 'Active',
          isActive: true,
          isUserSpecific: true,
          assignedUserName: 'Dr Neelam Khatri',
          allowedUserPhones: ['9876543210'],
          allowedUserEmails: ['neelam@example.com'],
        },
      ],
      200000,
    );

    const anonList = await service.getPromotions({ order_id: 'order_1' });
    assert.deepEqual(
      anonList.promotions.map((p: any) => p.code),
      ['ALL10'],
    );

    const otherList = await service.getPromotions({
      order_id: 'order_1',
      contact: '+919999988888',
      email: 'other@example.com',
    });
    assert.deepEqual(
      otherList.promotions.map((p: any) => p.code),
      ['ALL10'],
    );

    const vipList = await service.getPromotions({
      order_id: 'order_1',
      contact: '+91 98765-43210',
    });
    assert.deepEqual(
      vipList.promotions.map((p: any) => p.code),
      ['ALL10', 'VIPNEELAM'],
    );

    // Also resolves logged-in customer from snake_case notes (customer_phone / customer_email)
    const vipOrderService = new MagicCheckoutService(
      { validateStockForItems: async () => {} } as any,
      {
        getKeyId: () => 'rzp_live_test123',
        createRazorpayOrder: async (amount: number, receipt: string) => ({
          id: 'order_vip_notes',
          amount: Math.round(amount * 100),
          currency: 'INR',
          key: 'rzp_live_test123',
          receipt,
        }),
        getRazorpayClient: () => ({
          orders: {
            fetch: async () => ({
              id: 'order_vip_notes',
              amount: 200000,
              notes: {
                customer_phone: '+919876543210',
                customer_email: 'neelam@example.com',
              },
            }),
          },
        }),
      } as any,
      {} as any,
      {
        find: () => ({
          exec: async () => [
            {
              _id: 'coupon-public',
              code: 'ALL10',
              title: 'Public 10% Off',
              type: CouponType.PERCENTAGE,
              value: 10,
              minimumOrderValue: 500,
              status: 'Active',
              isActive: true,
            },
            {
              _id: 'coupon-vip',
              code: 'VIPNEELAM',
              title: 'VIP Coupon',
              type: CouponType.FIXED,
              value: 250,
              minimumOrderValue: 1000,
              status: 'Active',
              isActive: true,
              isUserSpecific: true,
              allowedUserPhones: ['9876543210'],
              allowedUserEmails: ['neelam@example.com'],
            },
          ],
        }),
      } as any,
    );
    const vipViaOrderNotes = await vipOrderService.getPromotions({
      order_id: 'rcpt_vip_1',
      razorpay_order_id: 'order_vip_notes',
    });
    assert.deepEqual(
      vipViaOrderNotes.promotions.map((p: any) => p.code),
      ['ALL10', 'VIPNEELAM'],
    );

    const missingIdApply: any = await service.applyPromotion({
      order_id: 'order_1',
      code: 'VIPNEELAM',
    });
    assert.equal(missingIdApply.failure_code, 'LOGIN_REQUIRED');

    const wrongUserApply: any = await service.applyPromotion({
      order_id: 'order_1',
      code: 'VIPNEELAM',
      contact: '+919999988888',
    });
    assert.equal(wrongUserApply.failure_code, 'INVALID_PROMOTION');

    const vipApplyByPhone: any = await service.applyPromotion({
      order_id: 'order_1',
      code: 'VIPNEELAM',
      contact: '+919876543210',
    });
    assert.equal(vipApplyByPhone.promotion.code, 'VIPNEELAM');
    assert.equal(vipApplyByPhone.promotion.value, 25000);

    const vipApplyByEmail: any = await service.applyPromotion({
      order_id: 'order_1',
      code: 'VIPNEELAM',
      email: 'NEELAM@example.com',
    });
    assert.equal(vipApplyByEmail.promotion.code, 'VIPNEELAM');
    assert.equal(vipApplyByEmail.promotion.value, 25000);
  });

  it('charges ₹99 Standard Delivery below ₹1,500 and FREE Express Delivery at ₹1,500+', async () => {
    const lowService = createService([], 100); // ₹1 item (< ₹1,500)
    const lowRes = await lowService.calculateShipping({
      order_id: 'order_low_ship',
      addresses: [{ id: '0', zipcode: '201301', state: 'UP' }],
    });
    assert.equal(lowRes.addresses[0].serviceable, true);
    assert.equal(lowRes.addresses[0].shipping_methods[0].shipping_fee, 9900);
    assert.equal(lowRes.addresses[0].shipping_methods[0].charge, 9900);
    assert.equal(lowRes.addresses[0].shipping_methods[0].name, 'Standard Delivery');

    const exactService = createService([], 150000); // ₹1,500 exactly
    const exactRes = await exactService.calculateShipping({
      order_id: 'order_free_ship',
      addresses: [{ id: '0', zipcode: '201301', state: 'UP' }],
    });
    assert.equal(exactRes.addresses[0].shipping_methods[0].shipping_fee, 0);
    assert.equal(exactRes.addresses[0].shipping_methods[0].charge, 0);
    assert.equal(exactRes.addresses[0].shipping_methods[0].name, 'Express Delivery');

    const lineItemsFallback = await exactService.calculateShipping({
      razorpay_order_id: '',
      line_items: [{ unit_price: 20000, quantity: 1 }],
      addresses: [{ id: '0', zipcode: '201301', state: 'UP' }],
    });
    assert.equal(lineItemsFallback.addresses[0].shipping_methods[0].shipping_fee, 9900);

    // Real Razorpay callback sends receipt in `order_id` and actual Razorpay order ID in `razorpay_order_id`
    const realRzpFreeRes = await exactService.calculateShipping({
      order_id: 'rcpt_magic_999',
      razorpay_order_id: 'order_free_ship',
      addresses: [{ id: '0', zipcode: '201301', state_code: 'UP' }],
    });
    assert.equal(realRzpFreeRes.addresses[0].shipping_methods[0].shipping_fee, 0);

    const realRzpLowRes = await lowService.calculateShipping({
      order_id: 'rcpt_magic_111',
      razorpay_order_id: 'order_low_ship',
      addresses: [{ id: '0', zipcode: '201301', state_code: 'UP' }],
    });
    assert.equal(realRzpLowRes.addresses[0].shipping_methods[0].shipping_fee, 9900);

    const noSubtotalSafeDefault = await exactService.calculateShipping({
      addresses: [{ id: '0', zipcode: '201301', state: 'UP' }],
    });
    assert.equal(noSubtotalSafeDefault.addresses[0].shipping_methods[0].shipping_fee, 9900);
  });

  it('resolves receipt order_id via cache/razorpay_order_id in applyPromotion and blocks double-applying storefront coupons', async () => {
    const coupons = [
      {
        _id: 'coupon-fest100',
        code: 'FEST100',
        title: 'FEST100 Discount Coupon',
        type: CouponType.PERCENTAGE,
        value: 20,
        minimumOrderValue: 100,
        maximumDiscount: 0,
        status: 'Active',
        isActive: true,
      },
    ];
    const ordersServiceMock: any = {
      validateStockForItems: async () => {},
    };
    const paymentsServiceMock: any = {
      getKeyId: () => 'rzp_live_test123',
      createRazorpayOrder: async (amount: number, receipt: string) => ({
        id: 'order_cached_100',
        amount: Math.round(amount * 100),
        currency: 'INR',
        key: 'rzp_live_test123',
        receipt,
      }),
      getRazorpayClient: () => ({
        orders: {
          fetch: async (id: string) =>
            id === 'order_with_store_coupon'
              ? {
                  id,
                  amount: 160000,
                  line_items_total: 160000,
                  notes: {
                    couponCode: 'FEST100',
                    cart_subtotal_paise: '200000',
                  },
                }
              : { id, amount: 200000, line_items_total: 200000 },
        },
      }),
    };
    const couponModelMock: any = {
      find: () => ({ exec: async () => coupons }),
      findOne: (filter: any) => ({
        exec: async () => coupons.find((c) => c.code === filter.code) || null,
      }),
    };

    const service = new MagicCheckoutService(
      ordersServiceMock,
      paymentsServiceMock,
      {} as any,
      couponModelMock,
    );

    // 1. Order created without storefront coupon -> applyPromotion works even with receipt order_id
    await service.createMagicOrder({
      amount: 2000,
      receipt: 'rcpt_magic_fresh',
      notes: { cart_subtotal_paise: '200000' },
    });

    const appliedViaReceipt: any = await service.applyPromotion({
      order_id: 'rcpt_magic_fresh',
      code: 'FEST100',
    });
    assert.ok(appliedViaReceipt.promotion);
    assert.equal(appliedViaReceipt.promotion.value, 40000); // 20% of ₹2,000

    // 2. Order created with storefront coupon already applied -> hide & block duplicate coupon in Magic Checkout
    const hiddenPromos = await service.getPromotions({
      order_id: 'rcpt_magic_discounted',
      razorpay_order_id: 'order_with_store_coupon',
    });
    assert.deepEqual(hiddenPromos.promotions, []);

    const blockedApply: any = await service.applyPromotion({
      order_id: 'rcpt_magic_discounted',
      razorpay_order_id: 'order_with_store_coupon',
      code: 'FEST100',
    });
    assert.equal(blockedApply.failure_code, 'INVALID_PROMOTION');
  });

  it('auto-authenticates guest checkout strictly from Razorpay server-verified contact in live mode', async () => {
    const crypto = await import('node:crypto');
    const keySecret = 'live_secret_xyz';
    const orderId = 'order_live_autologin';
    const paymentId = 'pay_live_autologin';
    const sig = crypto
      .createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    let razorpayVerifiedPhoneReturned = '+919822233344';
    const authCalls: any[] = [];
    const createdOrderUserIds: string[] = [];
    const savedTxns: any[] = [];

    const paymentsServiceMock: any = {
      getKeyId: () => 'rzp_live_key123',
      getKeySecret: () => keySecret,
      getRazorpayClient: () => ({
        orders: {
          fetch: async () => ({
            id: orderId,
            amount: 160000,
            line_items_total: 160000,
            shipping_fee: 0,
            customer_details: razorpayVerifiedPhoneReturned
              ? {
                  name: 'Verified Mom',
                  email: 'verified.mom@example.com',
                  contact: razorpayVerifiedPhoneReturned,
                  shipping_address: {
                    name: 'Verified Mom',
                    contact: razorpayVerifiedPhoneReturned,
                    line1: '12 Pink Park',
                    city: 'Jaipur',
                    state: 'Rajasthan',
                    zipcode: '302004',
                  },
                }
              : {},
          }),
        },
        payments: {
          fetch: async () => ({
            id: paymentId,
            amount: 160000,
            contact: razorpayVerifiedPhoneReturned || undefined,
          }),
        },
      }),
      recordPaymentTransaction: async (tx: any) => {
        savedTxns.push(tx);
      },
    };

    const ordersServiceMock: any = {
      createOrder: async (userId: string, payload: any) => {
        createdOrderUserIds.push(userId);
        return {
          id: 'TK77889',
          user: userId || null,
          customerName: payload.shippingAddress?.name,
          totalAmount: payload.totalAmount,
        };
      },
    };

    const orderModelMock: any = {
      findOne: () => ({ exec: async () => null }),
    };

    const authServiceMock: any = {
      findOrCreateCustomerFromVerifiedPhone: async (params: any) => {
        authCalls.push(params);
        return {
          user: {
            _id: '507f1f77bcf86cd799439077',
            name: params.name,
            phone: '+919822233344',
            role: 'CUSTOMER',
          },
          accessToken: 'jwt_verified_customer_token',
        };
      },
    };

    const service = new MagicCheckoutService(
      ordersServiceMock,
      paymentsServiceMock,
      orderModelMock,
      {} as any,
      undefined,
      authServiceMock,
    );

    const res: any = await service.verifyMagicPayment({
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: sig,
      userId: '',
      orderPayload: {
        items: [{ productId: 'P1', price: 1600, qty: 1 }],
        subtotal: 1600,
        totalAmount: 1600,
        shippingAddress: {
          name: 'Spoofed Client',
          phone: '9999900000',
        },
      },
    });

    assert.equal(authCalls.length, 1);
    assert.equal(authCalls[0].phone, '+919822233344');
    assert.deepEqual(createdOrderUserIds, ['507f1f77bcf86cd799439077']);
    assert.equal(res.auth?.accessToken, 'jwt_verified_customer_token');
    assert.equal(res.orderCreated, true);
    assert.equal(savedTxns.length, 1);

    // Live mode must NOT trust client payloadAddr.phone when Razorpay server contact is absent
    razorpayVerifiedPhoneReturned = '';
    const unverifiedRes: any = await service.verifyMagicPayment({
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: sig,
      userId: '',
      orderPayload: {
        items: [{ productId: 'P1', price: 1600, qty: 1 }],
        subtotal: 1600,
        totalAmount: 1600,
        shippingAddress: {
          name: 'Spoofed Client',
          phone: '9999900000',
        },
      },
    });
    assert.equal(authCalls.length, 1);
    assert.equal(unverifiedRes.auth, null);
  });
});
