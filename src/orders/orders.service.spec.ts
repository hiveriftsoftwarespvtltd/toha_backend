import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { DeliveryStatus, OrderStatus, PaymentStatus } from '../common/enums';
import { OrdersService } from './orders.service';

describe('OrdersService.updateOrderStatus state-based locks', () => {
  const createService = (initialOrder: Record<string, any>, cancelCalls: string[] = []) => {
    let stored: Record<string, any> = {
      ...initialOrder,
      save: async () => stored,
    };

    const orderModelMock: any = {
      findOne: ({ id }: any) => ({
        exec: async () => (stored.id === id ? stored : null),
      }),
    };

    const deliveryServiceMock: any = {
      cancelShipment: async (orderId: string) => {
        cancelCalls.push(orderId);
        stored.orderStatus = OrderStatus.CANCELLED;
        stored.deliveryStatus = DeliveryStatus.CANCELLED;
        return { order: stored };
      },
    };

    const service = new OrdersService(
      orderModelMock,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      deliveryServiceMock,
    );

    return { service, getOrder: () => stored };
  };

  it('allows pre-dispatch transitions when no Delhivery AWB is active', async () => {
    const { service, getOrder } = createService({
      id: 'TK10001',
      orderStatus: OrderStatus.PENDING,
      deliveryStatus: DeliveryStatus.NOT_SHIPPED,
      paymentStatus: PaymentStatus.COD,
      timeline: [],
    });

    await service.updateOrderStatus('TK10001', OrderStatus.CONFIRMED);
    assert.equal(getOrder().orderStatus, OrderStatus.CONFIRMED);

    await service.updateOrderStatus('TK10001', OrderStatus.PROCESSING);
    assert.equal(getOrder().orderStatus, OrderStatus.PROCESSING);
  });

  it('blocks manual transit changes when active Delhivery AWB exists, but routes CANCELLED to Delhivery cancelShipment', async () => {
    const cancelCalls: string[] = [];
    const { service, getOrder } = createService(
      {
        id: 'TK10002',
        orderStatus: OrderStatus.CONFIRMED,
        deliveryProvider: 'DELHIVERY',
        deliveryStatus: DeliveryStatus.MANIFESTED,
        awbNumber: '75433210000099',
        timeline: [],
      },
      cancelCalls,
    );

    await assert.rejects(
      () => service.updateOrderStatus('TK10002', OrderStatus.SHIPPED),
      BadRequestException,
    );
    await assert.rejects(
      () => service.updateOrderStatus('TK10002', OrderStatus.DELIVERED),
      BadRequestException,
    );

    await service.updateOrderStatus('TK10002', OrderStatus.CANCELLED);
    assert.deepEqual(cancelCalls, ['TK10002']);
    assert.equal(getOrder().orderStatus, OrderStatus.CANCELLED);
    assert.equal(getOrder().deliveryStatus, DeliveryStatus.CANCELLED);
  });

  it('blocks transitions on cancelled orders while allowing stale CONFIRMED -> CANCELLED reconciliation', async () => {
    const { service, getOrder } = createService({
      id: 'TK87833',
      orderStatus: OrderStatus.CONFIRMED,
      deliveryProvider: 'DELHIVERY',
      deliveryStatus: DeliveryStatus.CANCELLED,
      awbNumber: '75433210000055',
      timeline: [],
    });

    await assert.rejects(
      () => service.updateOrderStatus('TK87833', OrderStatus.PROCESSING),
      BadRequestException,
    );

    await service.updateOrderStatus('TK87833', OrderStatus.CANCELLED);
    assert.equal(getOrder().orderStatus, OrderStatus.CANCELLED);

    await assert.rejects(
      () => service.updateOrderStatus('TK87833', OrderStatus.CONFIRMED),
      BadRequestException,
    );
  });

  it('blocks reverting or cancelling already DELIVERED orders', async () => {
    const { service } = createService({
      id: 'TK10003',
      orderStatus: OrderStatus.DELIVERED,
      deliveryProvider: 'DELHIVERY',
      deliveryStatus: DeliveryStatus.DELIVERED,
      awbNumber: '75433210000100',
      timeline: [],
    });

    await assert.rejects(
      () => service.updateOrderStatus('TK10003', OrderStatus.SHIPPED),
      BadRequestException,
    );
    await assert.rejects(
      () => service.updateOrderStatus('TK10003', OrderStatus.CANCELLED),
      BadRequestException,
    );
  });
});

describe('OrdersService.trackOrder live tracking & lookup', () => {
  const makeTrackService = (
    orders: Record<string, any>[],
    deliverySyncFn?: (id: string) => Promise<any>,
    users: Record<string, any>[] = [],
  ) => {
    const orderModelMock: any = {
      findOne: (query: any) => ({
        exec: async () => {
          const clauses = Array.isArray(query?.$or) ? query.$or : [query];
          return (
            orders.find((o) =>
              clauses.some((clause: any) => {
                if (clause.id instanceof RegExp) return clause.id.test(String(o.id || ''));
                if (clause.id && o.id === clause.id) return true;
                if (clause.awbNumber && o.awbNumber === clause.awbNumber) return true;
                return false;
              }),
            ) || null
          );
        },
      }),
      find: (query: any) => {
        const targetPin = query?.['shippingAddress.pincode'];
        const phoneClauses = Array.isArray(query?.$or) ? query.$or : [];
        const matched = orders.filter((o) => {
          if (targetPin && String(o?.shippingAddress?.pincode || '') !== String(targetPin)) {
            return false;
          }
          if (phoneClauses.length === 0) return true;
          return phoneClauses.some((clause: any) => {
            const custRegex = clause.customerPhone;
            const shipRegex = clause['shippingAddress.phone'];
            if (custRegex instanceof RegExp && custRegex.test(String(o.customerPhone || ''))) {
              return true;
            }
            if (
              shipRegex instanceof RegExp &&
              shipRegex.test(String(o?.shippingAddress?.phone || ''))
            ) {
              return true;
            }
            if (clause?.user?.$in && Array.isArray(clause.user.$in)) {
              return clause.user.$in.some((uid: any) => String(uid) === String(o.user || ''));
            }
            return false;
          });
        });
        return {
          sort: () => ({
            limit: () => ({
              exec: async () => matched,
            }),
          }),
        };
      },
    };

    const settingsModelMock: any = {
      findOne: () => ({
        lean: () => ({
          exec: async () => ({
            storeName: 'Tohay Kids Festive Wear',
            legalEntityName: 'Tohay Kids',
            pan: 'AXXPK4042L',
          }),
        }),
      }),
    };

    const userModelMock: any = {
      find: (query: any) => ({
        select: () => ({
          lean: () => ({
            exec: async () => {
              const rx = query?.phone;
              if (!(rx instanceof RegExp)) return [];
              return users.filter((u) => rx.test(String(u.phone || '')));
            },
          }),
        }),
      }),
    };

    const deliveryServiceMock: any = deliverySyncFn
      ? { getTracking: (id: string) => deliverySyncFn(id) }
      : {};

    return new OrdersService(
      orderModelMock,
      {} as any,
      {} as any,
      userModelMock,
      {} as any,
      settingsModelMock,
      deliveryServiceMock,
    );
  };

  it('finds orders by #OrderID (case-insensitive) or AWB and returns trackingEvents + trackingUrl', async () => {
    const sampleOrder = {
      id: 'TK87833',
      customerName: 'Dr Neelam Khatri',
      customerPhone: '+919876543210',
      orderStatus: OrderStatus.CANCELLED,
      deliveryProvider: 'DELHIVERY',
      deliveryStatus: DeliveryStatus.CANCELLED,
      awbNumber: '75433210000055',
      paymentStatus: PaymentStatus.PAID,
      paymentMethod: 'Razorpay Magic Checkout',
      subtotal: 1500,
      discount: 0,
      shipping: 0,
      tax: 0,
      totalAmount: 1500,
      itemsCount: 1,
      shippingAddress: { flat: 'A-12', street: 'Sector 7', city: 'Jaipur', state: 'Rajasthan', pincode: '302004' },
      trackingEvents: [
        { status: 'Cancelled', location: 'Jaipur Hub', instructions: 'Order cancelled', timestamp: '2026-12-14T11:54:00Z' },
      ],
      timeline: [],
      items: [],
    };

    const service = makeTrackService([sampleOrder]);

    const byHashLower = await service.trackOrder('  #tk87833  ');
    assert.equal(byHashLower.id, 'TK87833');
    assert.equal(byHashLower.customerPhone, '******3210');
    assert.equal(byHashLower.trackingEvents.length, 1);
    assert.equal(
      byHashLower.trackingUrl,
      'https://www.delhivery.com/track/package/75433210000055',
    );

    const byAwb = await service.trackOrder('75433210000055');
    assert.equal(byAwb.id, 'TK87833');
  });

  it('syncs active Delhivery shipment on trackOrder and stays resilient if Delhivery throws', async () => {
    const activeOrder = {
      id: 'TK90011',
      customerName: 'Aarav Parent',
      customerPhone: '9876500001',
      orderStatus: OrderStatus.SHIPPED,
      deliveryProvider: 'DELHIVERY',
      deliveryStatus: DeliveryStatus.IN_TRANSIT,
      awbNumber: '75433210009999',
      paymentStatus: PaymentStatus.PAID,
      paymentMethod: 'Razorpay Magic Checkout',
      subtotal: 2000,
      discount: 0,
      shipping: 0,
      tax: 0,
      totalAmount: 2000,
      itemsCount: 1,
      shippingAddress: { flat: 'B-4', street: 'MG Road', city: 'Delhi', state: 'Delhi', pincode: '110001' },
      trackingEvents: [],
      timeline: [],
      items: [],
    };

    const syncCalls: string[] = [];
    const syncedService = makeTrackService([activeOrder], async (id) => {
      syncCalls.push(id);
      return {
        order: {
          ...activeOrder,
          orderStatus: OrderStatus.OUT_FOR_DELIVERY,
          deliveryStatus: DeliveryStatus.OUT_FOR_DELIVERY,
          trackingEvents: [
            { status: 'Dispatched', location: 'Delhi Hub', instructions: 'Out for delivery', timestamp: '2026-12-15T09:00:00Z' },
          ],
        },
      };
    });

    const res = await syncedService.trackOrder('TK90011');
    assert.deepEqual(syncCalls, ['TK90011']);
    assert.equal(res.orderStatus, OrderStatus.OUT_FOR_DELIVERY);
    assert.equal(res.trackingEvents.length, 1);

    const failingService = makeTrackService([activeOrder], async () => {
      throw new Error('Delhivery timeout');
    });
    const fallbackRes = await failingService.trackOrder('TK90011');
    assert.equal(fallbackRes.id, 'TK90011');
  });

  it('finds orders by verified 10-digit mobile number + 6-digit pincode and rejects invalid/mismatched lookups', async () => {
    const orders = [
      {
        id: 'TK75501',
        customerName: 'Guest Mom',
        customerPhone: '+917550553995',
        orderStatus: OrderStatus.SHIPPED,
        deliveryProvider: 'DELHIVERY',
        deliveryStatus: DeliveryStatus.IN_TRANSIT,
        awbNumber: '75433210001111',
        paymentStatus: PaymentStatus.PAID,
        paymentMethod: 'Razorpay Magic Checkout',
        subtotal: 1800,
        discount: 0,
        shipping: 0,
        tax: 0,
        totalAmount: 1800,
        itemsCount: 1,
        shippingAddress: {
          flat: '22 Park St',
          street: 'Jawahar Nagar',
          city: 'Jaipur',
          state: 'Rajasthan',
          pincode: '302004',
        },
        trackingEvents: [],
        timeline: [],
        items: [],
      },
      {
        id: 'TK75502',
        customerName: 'Other Pincode',
        customerPhone: '7550553995',
        orderStatus: OrderStatus.PROCESSING,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 1200,
        itemsCount: 1,
        shippingAddress: {
          flat: '99 Other',
          street: 'Road',
          city: 'Delhi',
          state: 'Delhi',
          pincode: '110001',
        },
        trackingEvents: [],
        timeline: [],
        items: [],
      },
    ];

    const service = makeTrackService(orders);

    const matched = await service.trackOrdersByPhoneAndPincode('75505 53995', '302004');
    assert.equal(matched.length, 1);
    assert.equal(matched[0].id, 'TK75501');
    assert.equal(matched[0].customerPhone, '******3995');

    const wrongPin = await service.trackOrdersByPhoneAndPincode('7550553995', '999999');
    assert.deepEqual(wrongPin, []);

    const accountPhoneService = makeTrackService(
      [
        {
          id: 'TK33969',
          user: 'user_999',
          customerName: 'Account Buyer',
          customerPhone: '+919987635143',
          orderStatus: OrderStatus.CANCELLED,
          totalAmount: 100,
          itemsCount: 1,
          shippingAddress: { pincode: '302017', city: 'Jaipur' },
          trackingEvents: [],
          timeline: [],
          items: [],
        },
      ],
      undefined,
      [{ _id: 'user_999', phone: '9990941460' }],
    );
    const matchedByAccountPhone = await accountPhoneService.trackOrdersByPhoneAndPincode('9990941460', '302017');
    assert.equal(matchedByAccountPhone.length, 1);
    assert.equal(matchedByAccountPhone[0].id, 'TK33969');

    await assert.rejects(
      () => service.trackOrdersByPhoneAndPincode('12345', '302004'),
      BadRequestException,
    );
    await assert.rejects(
      () => service.trackOrdersByPhoneAndPincode('7550553995', '3020'),
      BadRequestException,
    );
  });
});
