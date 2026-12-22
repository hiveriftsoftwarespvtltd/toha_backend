import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { DeliveryStatus, OrderStatus, PaymentStatus, ReturnStatus } from '../common/enums';
import { DelhiveryService } from './delhivery.service';
import { DeliverySyncScheduler } from './delivery-sync.scheduler';
import { DeliveryService } from './delivery.service';

class MockConfigService {
  private values: Record<string, string>;

  constructor(initial: Record<string, string> = {}) {
    this.values = {
      DELHIVERY_ENV: 'staging',
      DELHIVERY_API_BASE_URL: 'https://staging-express.delhivery.com',
      DELHIVERY_API_TOKEN: 'test-secret-token-xyz-999',
      DELHIVERY_PICKUP_LOCATION: 'TOHAY KIDS B2C',
      DELHIVERY_CLIENT_NAME: 'TOHAYKIDS_STAGING',
      DELHIVERY_PICKUP_CITY: 'Jaipur',
      DELHIVERY_PICKUP_STATE: 'Rajasthan',
      DELHIVERY_PICKUP_PINCODE: '302004',
      DELHIVERY_PICKUP_COUNTRY: 'India',
      DELHIVERY_PICKUP_ADDRESS:
        '7-KHA-9 Jaipur Jawahar Nagar Sector 7, Behind Old Antra Hospital, Jaipur, Rajasthan, India 302004',
      DELHIVERY_PICKUP_PHONE: '9876543210',
      DELHIVERY_PRODUCTION_BOOKING_ENABLED: 'false',
      DELHIVERY_WEBHOOK_SECRET: 'hook-secret-123',
      ...initial,
    };
  }

  get<T = string>(key: string): T | undefined {
    return this.values[key] as unknown as T;
  }

  set(key: string, value: string) {
    this.values[key] = value;
  }
}

function createDocWrapper<T extends Record<string, any>>(
  data: T,
  store: any[],
): T & { save: () => Promise<any> } {
  const doc: any = {
    ...data,
    save: async () => {
      const idx = store.findIndex(
        (item) =>
          (doc.id !== undefined && item.id === doc.id) ||
          (doc.orderId !== undefined && item.orderId === doc.orderId),
      );
      if (idx >= 0) store[idx] = doc;
      else store.push(doc);
      return doc;
    },
  };
  return doc;
}

function matchesFilter(doc: any, filter: Record<string, any>): boolean {
  for (const [key, val] of Object.entries(filter || {})) {
    if (key === '$or' && Array.isArray(val)) {
      if (!val.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      if ('$ne' in val && doc[key] === val.$ne) return false;
      if ('$in' in val && Array.isArray(val.$in) && !val.$in.includes(doc[key])) return false;
      if ('$nin' in val && Array.isArray(val.$nin) && val.$nin.includes(doc[key])) return false;
      if ('$exists' in val) {
        const exists = doc[key] !== undefined;
        if (exists !== val.$exists) return false;
      }
      continue;
    }
    if (doc[key] !== val) return false;
  }
  return true;
}

function createInMemoryModel(store: any[], keyField = 'id') {
  const ModelFn: any = function (record: any) {
    return createDocWrapper(record, store);
  };
  return Object.assign(ModelFn, {
    findOne: (filter: Record<string, any>) => {
      const execFn = async () => store.find((item) => matchesFilter(item, filter)) || null;
      return {
        sort: () => ({ exec: execFn }),
        exec: execFn,
      };
    },
    find: (filter: Record<string, any> = {}) => {
      let maxCount = Infinity;
      const execFn = async () => store.filter((item) => matchesFilter(item, filter)).slice(0, maxCount);
      const chain: any = {
        sort: () => chain,
        limit: (n: number) => {
          maxCount = n;
          return chain;
        },
        exec: execFn,
      };
      return chain;
    },
    findById: (_id: string) => ({
      exec: async () => store.find((item) => item._id === _id) || null,
    }),
    findOneAndUpdate: (
      filter: Record<string, any>,
      update: Record<string, any>,
      options: { upsert?: boolean; new?: boolean } = {},
    ) => ({
      exec: async () => {
        let idx = store.findIndex((item) => matchesFilter(item, filter));
        if (idx < 0) {
          if (!options.upsert) return null;
          // Simulate unique orderId constraint if record already exists for orderId
          if (filter.orderId && store.some((item) => item.orderId === filter.orderId)) {
            const err: any = new Error('Duplicate key error');
            err.code = 11000;
            throw err;
          }
          const created = createDocWrapper(
            {
              ...(update.$setOnInsert || {}),
              ...(update.$set || {}),
            },
            store,
          );
          store.push(created);
          return created;
        }
        const existing = store[idx];
        Object.assign(existing, update.$set || {});
        return existing;
      },
    }),
    seed: (record: any) => {
      const wrapped = createDocWrapper(record, store);
      store.push(wrapped);
      return wrapped;
    },
    _keyField: keyField,
  });
}

describe('Delhivery B2C Shipping Integration', () => {
  const originalFetch = globalThis.fetch;
  let config: MockConfigService;
  let delhiveryService: DelhiveryService;
  let deliveryService: DeliveryService;
  let orderStore: any[];
  let shipmentStore: any[];
  let settingsStore: any[];
  let fetchCalls: { url: string; init: RequestInit }[];

  beforeEach(() => {
    orderStore = [];
    shipmentStore = [];
    settingsStore = [];
    fetchCalls = [];

    config = new MockConfigService();
    delhiveryService = new DelhiveryService(config as any);

    const orderModel = createInMemoryModel(orderStore, 'id');
    const shipmentModel = createInMemoryModel(shipmentStore, 'orderId');
    const settingsModel = createInMemoryModel(settingsStore, '_id');

    settingsModel.seed({
      _id: 'settings-1',
      storeName: 'Tohay Kids Festive Wear',
      supportPhone: '+91 98765 43210',
    });

    deliveryService = new DeliveryService(
      orderModel as any,
      shipmentModel as any,
      settingsModel as any,
      delhiveryService,
      config as any,
    );

    orderModel.seed({
      _id: '65f000000000000000000001',
      id: 'TK10482',
      user: 'user-1',
      customerName: 'Aarav Sharma',
      customerEmail: 'aarav@example.com',
      customerPhone: '+91 98111 22334',
      items: [
        {
          productId: 'P101',
          name: 'Festive Silk Kurta Set',
          price: 1899,
          qty: 2,
          size: '4-5Y',
        },
      ],
      itemsCount: 2,
      subtotal: 3798,
      discount: 200,
      shipping: 0,
      tax: 180,
      totalAmount: 3598,
      paymentMethod: 'Cash on Delivery',
      paymentStatus: PaymentStatus.PENDING,
      orderStatus: OrderStatus.CONFIRMED,
      shippingAddress: {
        flat: '12B Rose Apartments',
        street: 'MG Road',
        city: 'New Delhi',
        state: 'Delhi',
        pincode: '110001',
      },
      timeline: [
        { status: 'Placed', date: '2026-12-01', completed: true, note: 'Placed' },
        { status: 'Confirmed', date: '2026-12-01', completed: true, note: 'Confirmed' },
        { status: 'Processing', date: '2026-12-01', completed: true, note: 'Processing' },
        { status: 'Shipped', date: 'Pending', completed: false, note: '' },
        { status: 'Delivered', date: 'Pending', completed: false, note: '' },
      ],
      courier: { name: 'Delhivery B2C', trackingNumber: '' },
      createdAt: new Date('2026-12-01T10:00:00Z'),
    });

    orderModel.seed({
      _id: '65f000000000000000000002',
      id: 'TK10483',
      user: 'user-2',
      customerName: 'Meera Patel',
      customerEmail: 'meera@example.com',
      customerPhone: '9822233445',
      items: [{ productId: 'P102', name: 'Princess Lehenga', price: 2499, qty: 1, size: '6-7Y' }],
      itemsCount: 1,
      subtotal: 2499,
      discount: 0,
      shipping: 0,
      tax: 125,
      totalAmount: 2499,
      paymentMethod: 'RAZORPAY',
      paymentStatus: PaymentStatus.PAID,
      orderStatus: OrderStatus.PROCESSING,
      shippingAddress: {
        flat: '402 Navrang',
        street: 'CG Road',
        city: 'Ahmedabad',
        state: 'Gujarat',
        pincode: '380009',
      },
      timeline: [
        { status: 'Placed', date: '2026-12-01', completed: true, note: '' },
        { status: 'Shipped', date: 'Pending', completed: false, note: '' },
        { status: 'Delivered', date: 'Pending', completed: false, note: '' },
      ],
      createdAt: new Date('2026-12-01T12:00:00Z'),
    });

    orderModel.seed({
      _id: '65f000000000000000000003',
      id: 'TK10484',
      user: 'user-3',
      customerName: 'Rohan Verma',
      customerEmail: 'rohan@example.com',
      customerPhone: '9833344556',
      items: [{ productId: 'P103', name: 'Denim Jacket', price: 999, qty: 1, size: '5-6Y' }],
      itemsCount: 1,
      subtotal: 999,
      discount: 0,
      shipping: 99,
      tax: 50,
      totalAmount: 1098,
      paymentMethod: 'COD',
      paymentStatus: PaymentStatus.PENDING,
      orderStatus: OrderStatus.CANCELLED,
      shippingAddress: {
        flat: '7',
        street: 'Civil Lines',
        city: 'Jaipur',
        state: 'Rajasthan',
        pincode: '302006',
      },
      timeline: [],
    });

    orderModel.seed({
      _id: '65f000000000000000000004',
      id: 'TK10485',
      user: 'user-4',
      customerName: 'Kiran Joshi',
      customerEmail: 'kiran@example.com',
      customerPhone: '9844455667',
      items: [{ productId: 'P104', name: 'Ethnic Set', price: 1299, qty: 1, size: '3-4Y' }],
      itemsCount: 1,
      subtotal: 1299,
      discount: 0,
      shipping: 99,
      tax: 65,
      totalAmount: 1398,
      paymentMethod: 'COD',
      paymentStatus: PaymentStatus.PENDING,
      orderStatus: OrderStatus.PENDING,
      shippingAddress: {
        flat: '11',
        street: 'Park Street',
        city: 'Kolkata',
        state: 'West Bengal',
        pincode: '700016',
      },
      timeline: [],
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push({ url, init });
      return handler(url, init);
    }) as typeof fetch;
  }

  function jsonResponse(body: any, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('1. validates runtime config cleanly without leaking secrets and blocks unverified production booking', async () => {
    config.set('DELHIVERY_API_TOKEN', '');
    await assert.rejects(
      () => deliveryService.checkServiceability('110001'),
      (err: any) => err instanceof ServiceUnavailableException && !String(err.message).includes('test-secret-token'),
    );

    const status = deliveryService.getConfigStatus();
    assert.equal(status.configured, false);
    assert.equal(status.hasToken, false);
    assert.equal('token' in status, false);

    config.set('DELHIVERY_API_TOKEN', 'prod-secret-token-should-not-leak');
    config.set('DELHIVERY_ENV', 'production');
    config.set('DELHIVERY_API_BASE_URL', 'https://track.delhivery.com');
    config.set('DELHIVERY_PRODUCTION_BOOKING_ENABLED', 'false');

    await assert.rejects(
      () =>
        deliveryService.createShipment({
          orderId: 'TK10482',
          packageWeight: 500,
          packageLength: 25,
          packageBreadth: 20,
          packageHeight: 10,
        }),
      (err: any) => err instanceof ForbiddenException,
    );
  });

  it('2. validates Indian pincode format and parses Delhivery serviceability (serviceable vs NSZ)', async () => {
    await assert.rejects(
      () => deliveryService.checkServiceability('12345'),
      (err: any) => err instanceof BadRequestException,
    );
    await assert.rejects(
      () => deliveryService.checkServiceability('010001'),
      (err: any) => err instanceof BadRequestException,
    );

    mockFetch((url) => {
      if (url.includes('filter_codes=110001')) {
        return jsonResponse({
          delivery_codes: [
            {
              postal_code: {
                pin: 110001,
                pre_paid: 'Y',
                cod: 'Y',
                pickup: 'Y',
                is_oda: 'N',
                city: 'New Delhi',
                district: 'Central Delhi',
                state_code: 'DL',
                remarks: '',
              },
            },
          ],
        });
      }
      return jsonResponse({ delivery_codes: [] });
    });

    const okRes = await deliveryService.checkServiceability('110001');
    assert.equal(okRes.serviceable, true);
    assert.equal(okRes.codAvailable, true);
    assert.equal(okRes.prepaidAvailable, true);
    assert.equal(okRes.city, 'New Delhi');

    const authHeader = (fetchCalls[0].init.headers as Record<string, string>).Authorization;
    assert.equal(authHeader, 'Token test-secret-token-xyz-999');

    const badRes = await deliveryService.checkServiceability('999999');
    assert.equal(badRes.serviceable, false);
    assert.equal(badRes.codAvailable, false);
  });

  it('3. calculates estimated shipping charges using volumetric weight and saves estimate on order', async () => {
    mockFetch((url) => {
      if (url.includes('/c/api/pin-codes/json/')) {
        return jsonResponse({
          delivery_codes: [{ postal_code: { pre_paid: 'Y', cod: 'Y', pickup: 'Y', city: 'New Delhi' } }],
        });
      }
      if (url.includes('/api/kinko/v1/invoice/charges/.json')) {
        // 30*25*8 / 5000 = 1.2kg = 1200g (> 500g actual weight)
        assert.ok(url.includes('cgm=1200'), `Expected chargeable weight 1200 in query, got ${url}`);
        assert.ok(url.includes('pt=COD'));
        assert.ok(url.includes('cod=3598'));
        assert.ok(url.includes('o_pin=302004'));
        assert.ok(url.includes('d_pin=110001'));
        return jsonResponse([{ total_amount: 118.5, charge_DL: 80, charge_COD: 25, charge_FSC: 13.5 }]);
      }
      return jsonResponse({}, 404);
    });

    const result = await deliveryService.calculateShippingCost({
      destinationPincode: '110001',
      weightGrams: 500,
      lengthCm: 30,
      breadthCm: 25,
      heightCm: 8,
      paymentMode: 'COD',
      codAmount: 3598,
      shippingMode: 'Express',
      orderId: 'TK10482',
    });

    assert.equal(result.charge.estimatedShippingCharge, 118.5);
    assert.equal(result.charge.volumetricWeightGrams, 1200);
    assert.equal(result.charge.chargeableWeightGrams, 1200);
    assert.equal(result.charge.isEstimate, true);
    assert.equal(orderStore.find((o) => o.id === 'TK10482').estimatedShippingCharges, 118.5);
  });

  it('4. creates COD & Pre-paid shipments from MongoDB order data without touching paymentStatus', async () => {
    let manifestBodies: any[] = [];
    mockFetch((url, init) => {
      if (url.includes('/c/api/pin-codes/json/')) {
        return jsonResponse({
          delivery_codes: [{ postal_code: { pre_paid: 'Y', cod: 'Y', pickup: 'Y', city: 'Delhi' } }],
        });
      }
      if (url.includes('/api/kinko/v1/invoice/charges/.json')) {
        return jsonResponse([{ total_amount: 95.0 }]);
      }
      if (url.includes('/api/cmu/create.json')) {
        const params = new URLSearchParams(String(init.body || ''));
        assert.equal(params.get('format'), 'json');
        const payload = JSON.parse(params.get('data') || '{}');
        manifestBodies.push(payload);
        const orderRef = payload.shipments[0].order;
        const awb = orderRef === 'TK10482' ? '1234567890123' : '9988776655443';
        return jsonResponse({
          success: true,
          upload_wbn: `UPL-${orderRef}`,
          packages: [{ status: 'Success', waybill: awb, refnum: orderRef, remarks: '' }],
        });
      }
      return jsonResponse({}, 404);
    });

    // COD order
    const codRes = await deliveryService.createShipment({
      orderId: 'TK10482',
      packageWeight: 600,
      packageLength: 30,
      packageBreadth: 22,
      packageHeight: 8,
      shippingMode: 'Express',
      idempotencyKey: 'idem-tk10482',
    });

    assert.equal(codRes.awbNumber, '1234567890123');
    assert.equal(codRes.order.deliveryProvider, 'DELHIVERY');
    assert.equal(codRes.order.deliveryStatus, DeliveryStatus.SHIPMENT_CREATED);
    assert.equal(codRes.order.paymentStatus, PaymentStatus.PENDING); // Payment status preserved!
    assert.equal(codRes.order.courier.name, 'Delhivery');
    assert.equal(codRes.order.courier.trackingNumber, '1234567890123');

    const codManifest = manifestBodies[0];
    assert.equal(codManifest.pickup_location.name, 'TOHAY KIDS B2C');
    assert.equal(codManifest.pickup_location.pin_code, '302004');
    assert.equal(codManifest.shipments[0].name, 'Aarav Sharma');
    assert.equal(codManifest.shipments[0].phone, '9811122334');
    assert.equal(codManifest.shipments[0].payment_mode, 'COD');
    assert.equal(codManifest.shipments[0].cod_amount, '3598.00');

    // Prepaid Razorpay order
    const prepaidRes = await deliveryService.createShipment({
      orderId: 'TK10483',
      packageWeight: 450,
      packageLength: 28,
      packageBreadth: 20,
      packageHeight: 6,
      shippingMode: 'Express',
    });
    assert.equal(prepaidRes.awbNumber, '9988776655443');
    assert.equal(prepaidRes.order.paymentStatus, PaymentStatus.PAID);
    assert.equal(manifestBodies[1].shipments[0].payment_mode, 'Pre-paid');
    assert.equal(manifestBodies[1].shipments[0].cod_amount, '0');
  });

  it('5. prevents duplicate shipments, supports safe idempotent retries, and rejects cancelled/unconfirmed orders', async () => {
    await assert.rejects(
      () =>
        deliveryService.createShipment({
          orderId: 'TK10484', // CANCELLED
          packageWeight: 500,
          packageLength: 20,
          packageBreadth: 20,
          packageHeight: 10,
        }),
      (err: any) => err instanceof BadRequestException,
    );

    await assert.rejects(
      () =>
        deliveryService.createShipment({
          orderId: 'TK10485', // PENDING
          packageWeight: 500,
          packageLength: 20,
          packageBreadth: 20,
          packageHeight: 10,
        }),
      (err: any) => err instanceof BadRequestException,
    );

    mockFetch((url) => {
      if (url.includes('/c/api/pin-codes/json/')) {
        return jsonResponse({ delivery_codes: [{ postal_code: { pre_paid: 'Y', cod: 'Y' } }] });
      }
      if (url.includes('/api/kinko/v1/invoice/charges/.json')) {
        return jsonResponse([{ total_amount: 85 }]);
      }
      if (url.includes('/api/cmu/create.json')) {
        return jsonResponse({
          success: true,
          upload_wbn: 'UPL-1',
          packages: [{ status: 'Success', waybill: 'AWBDUP1001', refnum: 'TK10482' }],
        });
      }
      return jsonResponse({}, 404);
    });

    await deliveryService.createShipment({
      orderId: 'TK10482',
      packageWeight: 500,
      packageLength: 20,
      packageBreadth: 20,
      packageHeight: 10,
      idempotencyKey: 'retry-key-1',
    });

    const callsBeforeRetry = fetchCalls.length;

    // Matching idempotency key -> safe replay without calling Delhivery again
    const replay = await deliveryService.createShipment({
      orderId: 'TK10482',
      packageWeight: 500,
      packageLength: 20,
      packageBreadth: 20,
      packageHeight: 10,
      idempotencyKey: 'retry-key-1',
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.awbNumber, 'AWBDUP1001');
    assert.equal(fetchCalls.length, callsBeforeRetry);

    // Retrying without matching idempotency key -> ConflictException
    await assert.rejects(
      () =>
        deliveryService.createShipment({
          orderId: 'TK10482',
          packageWeight: 500,
          packageLength: 20,
          packageBreadth: 20,
          packageHeight: 10,
        }),
      (err: any) => err instanceof ConflictException,
    );
    assert.equal(fetchCalls.length, callsBeforeRetry);
  });

  it('6. handles shipping label JSON + PDF, pickup request, duplicate pickup block, tracking & webhook safely', async () => {
    mockFetch((url) => {
      if (url.includes('/c/api/pin-codes/json/')) {
        return jsonResponse({ delivery_codes: [{ postal_code: { pre_paid: 'Y', cod: 'Y' } }] });
      }
      if (url.includes('/api/kinko/v1/invoice/charges/.json')) {
        return jsonResponse([{ total_amount: 102 }]);
      }
      if (url.includes('/api/cmu/create.json')) {
        return jsonResponse({
          success: true,
          upload_wbn: 'UPL-TK10482',
          packages: [{ status: 'Success', waybill: '1234567890999', refnum: 'TK10482' }],
        });
      }
      if (url.includes('/api/p/packing_slip') && !url.includes('pdf=true')) {
        return jsonResponse({
          packages_found: 1,
          packages: [
            {
              wbn: '1234567890999',
              oid: 'TK10482',
              name: 'Aarav Sharma',
              pin: '110001',
              sort_code: 'DEL/IPC',
              token: 'should-be-stripped',
            },
          ],
        });
      }
      if (url.includes('/api/p/packing_slip') && url.includes('pdf=true')) {
        return new Response(Buffer.from('%PDF-1.4 fake-pdf-label'), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      if (url.includes('/fm/request/new/')) {
        return jsonResponse({
          pickup_id: 'PKP-5566',
          pickup_location_name: 'TOHAY KIDS B2C',
          pickup_date: '2099-01-15',
          pickup_time: '14:00:00',
          packages_count: 1,
          incoming_center_name: 'Jaipur_Central',
        });
      }
      if (url.includes('/api/v1/packages/json/')) {
        return jsonResponse({
          ShipmentData: [
            {
              Shipment: {
                AWB: '1234567890999',
                ReferenceNo: 'TK10482',
                PickUpDate: '2026-12-03T11:00:00',
                Destination: 'New Delhi',
                NSLCode: 'X-UCI',
                Status: {
                  Status: 'In Transit',
                  StatusType: 'UD',
                  StatusLocation: 'Gurgaon_Hub',
                  StatusDateTime: '2026-12-03T15:00:00',
                  Instructions: 'Bagged for destination hub',
                },
                Scans: [
                  {
                    ScanDetail: {
                      Scan: 'In Transit',
                      ScanType: 'UD',
                      StatusCode: 'X-UCI',
                      ScannedLocation: 'Gurgaon_Hub',
                      Instructions: 'Bagged for destination hub',
                      ScanDateTime: '2026-12-03T15:00:00',
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    await deliveryService.createShipment({
      orderId: 'TK10482',
      packageWeight: 550,
      packageLength: 28,
      packageBreadth: 22,
      packageHeight: 9,
    });

    // JSON Label
    const labelJson = await deliveryService.generateShippingLabel('TK10482', false);
    assert.equal(labelJson.awbNumber, '1234567890999');
    assert.equal(labelJson.shippingLabel.payload.wbn, '1234567890999');
    assert.equal('token' in labelJson.shippingLabel.payload, false);

    // PDF Label
    const labelPdf = await deliveryService.generateShippingLabel('TK10482', true, '4R');
    assert.equal(labelPdf.format, 'pdf');
    assert.ok(Buffer.isBuffer(labelPdf.buffer));

    // A missing pickup ID must never reopen pickup after the parcel has moved.
    const originalStatus = orderStore[0].deliveryStatus;
    const beforeInvalidPickup = fetchCalls.length;
    for (const status of [DeliveryStatus.IN_TRANSIT, DeliveryStatus.DELIVERED, DeliveryStatus.RTO]) {
      orderStore[0].deliveryStatus = status;
      await assert.rejects(
        () => deliveryService.raisePickupRequest({
          orderId: 'TK10482', pickupDate: '2099-01-15', pickupTime: '14:00:00',
        }),
        BadRequestException,
      );
    }
    assert.equal(fetchCalls.length, beforeInvalidPickup);
    orderStore[0].deliveryStatus = originalStatus;

    // Pickup Request
    const pickup = await deliveryService.raisePickupRequest({
      orderId: 'TK10482',
      pickupDate: '2099-01-15',
      pickupTime: '14:00:00',
      expectedPackageCount: 1,
    });
    assert.equal(pickup.pickupRequest.pickupId, 'PKP-5566');
    assert.equal(pickup.order.deliveryStatus, DeliveryStatus.PICKUP_SCHEDULED);

    // Duplicate pickup request blocked
    await assert.rejects(
      () =>
        deliveryService.raisePickupRequest({
          orderId: 'TK10482',
          pickupDate: '2099-01-16',
          pickupTime: '14:00:00',
          expectedPackageCount: 1,
        }),
      (err: any) => err instanceof ConflictException,
    );

    // Manual tracking refresh (note: lastTrackingUpdate was set at shipment creation just now, wait >0ms? Cooldown check: reset lastTrackingUpdate old enough)
    orderStore[0].lastTrackingUpdate = new Date(Date.now() - 120_000);
    const track1 = await deliveryService.getTracking('TK10482', true);
    assert.equal(track1.deliveryStatus, DeliveryStatus.IN_TRANSIT);
    assert.equal(track1.orderStatus, OrderStatus.SHIPPED);

    // Controlled cache prevents duplicate call within window
    const callsAfterTrack = fetchCalls.length;
    const cachedTrack = await deliveryService.getTracking('TK10482', false);
    assert.equal(cachedTrack.fromCache, true);
    assert.equal(fetchCalls.length, callsAfterTrack);

    // Webhook secret rejection + valid webhook Delivered update (paymentStatus MUST remain untouched!)
    await assert.rejects(
      () => deliveryService.handleWebhook({ Shipment: { AWB: '1234567890999' } }, 'wrong-secret'),
      (err: any) => err instanceof UnauthorizedException,
    );

    const hookRes = await deliveryService.handleWebhook(
      {
        Shipment: {
          AWB: '1234567890999',
          ReferenceNo: 'TK10482',
          DeliveryDate: '2026-12-04T16:30:00Z',
          Status: {
            Status: 'Delivered',
            StatusType: 'DL',
            StatusLocation: 'New Delhi_South',
            Instructions: 'Delivered to consignee',
            StatusDateTime: '2026-12-04T16:30:00Z',
          },
        },
      },
      'hook-secret-123',
    );

    assert.equal(hookRes.processed, true);
    assert.equal(hookRes.deliveryStatus, DeliveryStatus.DELIVERED);
    assert.equal(hookRes.orderStatus, OrderStatus.DELIVERED);
    // COD order paymentStatus must NOT be overwritten by webhook
    assert.equal(orderStore[0].paymentStatus, PaymentStatus.PENDING);

    // RTO status mapping check
    assert.equal(
      deliveryService.mapDelhiveryStatusToDeliveryStatus('RTO Initiated', 'RT', 'EOD-1', true),
      DeliveryStatus.RTO,
    );
    assert.equal(
      deliveryService.mapDelhiveryStatusToDeliveryStatus('Dispatched to Consignee', 'OO', '', true),
      DeliveryStatus.OUT_FOR_DELIVERY,
    );
    assert.equal(
      deliveryService.mapDelhiveryStatusToDeliveryStatus('Undelivered - Customer Refused', 'UD', '', true),
      DeliveryStatus.DELIVERY_FAILED,
    );
  });

  it('7. cancels Delhivery shipment via /api/p/edit, handles idempotency, and blocks delivered or unshipped orders', async () => {
    // Missing AWB / unshipped order must reject
    await assert.rejects(
      () => deliveryService.cancelShipment('TK10483'),
      (err: any) => err instanceof BadRequestException,
    );

    // Seed active Delhivery shipment on TK10482
    orderStore[0].deliveryProvider = 'DELHIVERY';
    orderStore[0].awbNumber = '1234567890999';
    orderStore[0].deliveryStatus = DeliveryStatus.SHIPMENT_CREATED;
    orderStore[0].orderStatus = OrderStatus.PROCESSING;
    orderStore[0].pickupRequestStatus = 'SCHEDULED';
    shipmentStore.push({
      orderId: 'TK10482',
      provider: 'DELHIVERY',
      awbNumber: '1234567890999',
      status: DeliveryStatus.SHIPMENT_CREATED,
      trackingEvents: [],
    });

    mockFetch((url, init) => {
      if (url.includes('/api/p/edit')) {
        assert.equal(init.method, 'POST');
        const payload = JSON.parse(String(init.body || '{}'));
        assert.equal(payload.waybill, '1234567890999');
        assert.equal(payload.cancellation, 'true');
        return jsonResponse({
          status: true,
          waybill: '1234567890999',
          remark: 'Order has been cancelled',
        });
      }
      return jsonResponse({ unexpected: url }, 404);
    });

    const cancelRes = await deliveryService.cancelShipment('TK10482');
    assert.equal(cancelRes.alreadyCancelled, false);
    assert.equal(cancelRes.awbNumber, '1234567890999');
    assert.equal(orderStore[0].deliveryStatus, DeliveryStatus.CANCELLED);
    assert.equal(orderStore[0].orderStatus, OrderStatus.CANCELLED);
    assert.equal(orderStore[0].pickupRequestStatus, 'CANCELLED');
    assert.equal(shipmentStore[0].status, DeliveryStatus.CANCELLED);
    assert.equal(fetchCalls.length, 1);

    // Idempotent retry makes no duplicate API call
    const retryRes = await deliveryService.cancelShipment('TK10482');
    assert.equal(retryRes.alreadyCancelled, true);
    assert.equal(fetchCalls.length, 1);

    // Delivered order cannot be cancelled
    orderStore[1].deliveryProvider = 'DELHIVERY';
    orderStore[1].awbNumber = '999888777666';
    orderStore[1].deliveryStatus = DeliveryStatus.DELIVERED;
    await assert.rejects(
      () => deliveryService.cancelShipment('TK10483'),
      (err: any) => err instanceof BadRequestException,
    );

    // Delhivery API rejection preserves non-cancelled status and stores lastApiError
    orderStore[1].deliveryStatus = DeliveryStatus.PICKED_UP;
    mockFetch((url) => {
      if (url.includes('/api/p/edit')) {
        return jsonResponse({
          status: false,
          remark: 'Shipment cannot be cancelled in current state',
        });
      }
      return jsonResponse({ unexpected: url }, 404);
    });

    await assert.rejects(
      () => deliveryService.cancelShipment('TK10483'),
      (err: any) =>
        err instanceof BadRequestException &&
        err.message.includes('Shipment cannot be cancelled in current state'),
    );
    assert.equal(orderStore[1].deliveryStatus, DeliveryStatus.PICKED_UP);

    // Syncing Delhivery dashboard cancellation via webhook or tracking updates BOTH deliveryStatus and orderStatus to CANCELLED
    orderStore[1].orderStatus = OrderStatus.SHIPPED;
    const cancelHook = await deliveryService.handleWebhook(
      {
        Shipment: {
          AWB: '999888777666',
          ReferenceNo: 'TK10483',
          Status: {
            Status: 'Cancelled',
            StatusType: 'CN',
            StatusLocation: 'Delhivery One Dashboard',
            Instructions: 'Order cancelled by seller',
            StatusDateTime: '2026-12-12T14:45:00Z',
          },
        },
      },
      'hook-secret-123',
    );
    assert.equal(cancelHook.processed, true);
    assert.equal(cancelHook.deliveryStatus, DeliveryStatus.CANCELLED);
    assert.equal(cancelHook.orderStatus, OrderStatus.CANCELLED);
    assert.equal(orderStore[1].orderStatus, OrderStatus.CANCELLED);

    // PDF label download via Delhivery pdf_download_link JSON response & empty/cancelled AWB error
    orderStore[0].deliveryStatus = DeliveryStatus.SHIPMENT_CREATED;
    mockFetch((url) => {
      if (url.includes('/api/p/packing_slip') && url.includes('pdf=true')) {
        return jsonResponse({
          packages_found: 1,
          packages: [
            {
              wbn: '1234567890999',
              pdf_download_link: 'https://delhivery-s3.example.com/label-123.pdf',
            },
          ],
        });
      }
      if (url === 'https://delhivery-s3.example.com/label-123.pdf') {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      return jsonResponse({ unexpected: url }, 404);
    });

    const pdfViaLink = await deliveryService.generateShippingLabel('TK10482', true, '4R');
    assert.equal(pdfViaLink.format, 'pdf');
    assert.equal(pdfViaLink.buffer?.toString('utf8'), '%PDF-');

    mockFetch((url) => {
      if (url.includes('/api/p/packing_slip')) {
        return jsonResponse({ packages_found: 0, packages: [] });
      }
      return jsonResponse({ unexpected: url }, 404);
    });
    await assert.rejects(
      () => deliveryService.generateShippingLabel('TK10482', true, '4R'),
      (err: any) =>
        err instanceof BadRequestException &&
        err.message.includes('no active label'),
    );
  });

  it('8. creates, syncs (DTO -> RETURNED + RECEIVED), and cancels Delhivery Reverse Pickup (RVP) with payment_mode=Pickup', async () => {
    const returnStore: any[] = [];
    const returnModel = createInMemoryModel(returnStore, 'id');
    const orderModelLocal = createInMemoryModel(orderStore, 'id');
    const shipmentModelLocal = createInMemoryModel(shipmentStore, 'orderId');
    const settingsModelLocal = createInMemoryModel(settingsStore, '_id');

    const rvpDeliveryService = new DeliveryService(
      orderModelLocal as any,
      shipmentModelLocal as any,
      settingsModelLocal as any,
      delhiveryService,
      config as any,
      returnModel as any,
    );

    // Non-delivered order must reject reverse pickup
    await assert.rejects(
      () => rvpDeliveryService.createReversePickup({ orderId: 'TK10485', type: 'RETURN' }),
      (err: any) => err instanceof BadRequestException,
    );

    // Delivered order TK10482 with existing forward shipment
    orderStore[0].orderStatus = OrderStatus.DELIVERED;
    orderStore[0].deliveryProvider = 'DELHIVERY';
    orderStore[0].deliveryStatus = DeliveryStatus.DELIVERED;
    orderStore[0].awbNumber = 'FWD1234567890';

    mockFetch((url, init) => {
      if (url.includes('filter_codes=110001')) {
        return jsonResponse({
          delivery_codes: [
            {
              postal_code: {
                pin: 110001,
                pre_paid: 'Y',
                cod: 'Y',
                pickup: 'Y',
                city: 'New Delhi',
                state_code: 'DL',
                remarks: '',
              },
            },
          ],
        });
      }
      if (url.includes('/api/cmu/create.json')) {
        const rawBody = String(init.body || '');
        const encodedData = rawBody.split('data=')[1] || '';
        const parsed = JSON.parse(decodeURIComponent(encodedData));
        const shp = parsed.shipments[0];
        assert.equal(shp.payment_mode, 'Pickup');
        assert.equal(shp.cod_amount, '0');
        assert.equal(shp.order, 'RVP-TK10482');
        assert.equal(shp.pin, '110001');
        assert.equal(shp.return_pin, '302004');
        return jsonResponse({
          success: true,
          upload_wbn: 'RVP-UPL-1',
          packages: [{ waybill: 'RVP999000111', status: 'Success' }],
        });
      }
      return jsonResponse({ unexpected: url }, 404);
    });

    const rvpRes = await rvpDeliveryService.createReversePickup({
      orderId: 'TK10482',
      type: 'EXCHANGE',
      reason: 'Need larger size 8-9Y',
      idempotencyKey: 'rvp-key-1',
    });

    assert.equal(rvpRes.awbNumber, 'RVP999000111');
    assert.equal(orderStore[0].awbNumber, 'FWD1234567890');
    assert.equal(orderStore[0].deliveryStatus, DeliveryStatus.DELIVERED);
    assert.equal(orderStore[0].reverseAwbNumber, 'RVP999000111');
    assert.equal(orderStore[0].reverseDeliveryStatus, DeliveryStatus.PICKUP_SCHEDULED);
    assert.equal(orderStore[0].orderStatus, OrderStatus.RETURN_REQUESTED);
    assert.equal(returnStore.length, 1);
    assert.equal(returnStore[0].status, ReturnStatus.PICKUP_SCHEDULED);
    assert.equal(returnStore[0].reverseAwbNumber, 'RVP999000111');

    // Idempotent replay works & non-idempotent duplicate rejects
    const replay = await rvpDeliveryService.createReversePickup({
      orderId: 'TK10482',
      idempotencyKey: 'rvp-key-1',
    });
    assert.equal(replay.idempotentReplay, true);
    await assert.rejects(
      () => rvpDeliveryService.createReversePickup({ orderId: 'TK10482', idempotencyKey: 'other' }),
      (err: any) => err instanceof ConflictException,
    );

    // Webhook DTO (Delivered to Origin) transitions order -> RETURNED and return -> RECEIVED
    const hookRes = await rvpDeliveryService.handleWebhook(
      {
        Shipment: {
          AWB: 'RVP999000111',
          ReferenceNo: 'RVP-TK10482',
          Status: {
            Status: 'DTO',
            StatusType: 'DL',
            StatusLocation: 'Jaipur Warehouse',
            Instructions: 'Delivered to Origin',
            StatusDateTime: '2026-12-16T15:00:00Z',
          },
        },
      },
      'hook-secret-123',
    );
    assert.equal(hookRes.processed, true);
    assert.equal(hookRes.isReverse, true);
    assert.equal(orderStore[0].reverseDeliveryStatus, DeliveryStatus.DELIVERED);
    assert.equal(orderStore[0].orderStatus, OrderStatus.RETURNED);
    assert.equal(returnStore[0].status, ReturnStatus.RECEIVED);

    // Cancel active RVP before pickup
    orderStore[1].orderStatus = OrderStatus.RETURN_REQUESTED;
    orderStore[1].reverseDeliveryProvider = 'DELHIVERY';
    orderStore[1].reverseAwbNumber = 'RVP777888999';
    orderStore[1].reverseDeliveryStatus = DeliveryStatus.PICKUP_SCHEDULED;
    mockFetch((url) => {
      if (url.includes('/api/p/edit')) {
        return jsonResponse({ status: true, waybill: 'RVP777888999', remark: 'RVP cancelled' });
      }
      return jsonResponse({ unexpected: url }, 404);
    });
    const cancelRvpRes = await rvpDeliveryService.cancelReversePickup('TK10483');
    assert.equal(cancelRvpRes.awbNumber, 'RVP777888999');
    assert.equal(orderStore[1].reverseDeliveryStatus, DeliveryStatus.CANCELLED);

    // Delhivery X-PNP & DTUP-210 ("Not Picked" + "Shipment not received from client" / "Seller cancelled the order") map to CANCELLED
    assert.equal(
      rvpDeliveryService.mapDelhiveryStatusToDeliveryStatus(
        'Not Picked',
        'UD',
        'X-PNP',
        true,
        false,
        'Shipment not received from client',
      ),
      DeliveryStatus.CANCELLED,
    );
    assert.equal(
      rvpDeliveryService.mapDelhiveryStatusToDeliveryStatus(
        'Not Picked',
        'UD',
        'DTUP-210',
        true,
        false,
        'Seller cancelled the order',
      ),
      DeliveryStatus.CANCELLED,
    );
  });

  it('9. syncAllActiveShipments & DeliverySyncScheduler sync active forward + reverse shipments and skip terminal/cached orders', async () => {
    // Active forward shipment (TK10482 - stale lastTrackingUpdate -> needs sync -> Delivered!)
    orderStore[0].deliveryProvider = 'DELHIVERY';
    orderStore[0].awbNumber = 'FWD-SYNC-1';
    orderStore[0].deliveryStatus = DeliveryStatus.OUT_FOR_DELIVERY;
    orderStore[0].orderStatus = OrderStatus.OUT_FOR_DELIVERY;
    orderStore[0].lastTrackingUpdate = new Date(Date.now() - 20 * 60 * 1000);

    // Active reverse shipment (TK10483 - stale lastReverseTrackingUpdate -> needs sync -> DTO/RETURNED!)
    orderStore[1].orderStatus = OrderStatus.RETURN_REQUESTED;
    orderStore[1].reverseDeliveryProvider = 'DELHIVERY';
    orderStore[1].reverseAwbNumber = 'RVP-SYNC-2';
    orderStore[1].reverseDeliveryStatus = DeliveryStatus.PICKUP_SCHEDULED;
    orderStore[1].lastReverseTrackingUpdate = new Date(Date.now() - 20 * 60 * 1000);

    // Terminal order (TK10484 - CANCELLED -> must NOT be polled)
    orderStore[2].deliveryProvider = 'DELHIVERY';
    orderStore[2].awbNumber = 'TERM-CANCEL-3';
    orderStore[2].deliveryStatus = DeliveryStatus.CANCELLED;

    mockFetch((url) => {
      if (url.includes('waybill=FWD-SYNC-1')) {
        return jsonResponse({
          ShipmentData: [
            {
              Shipment: {
                AWB: 'FWD-SYNC-1',
                ReferenceNo: 'TK10482',
                DeliveryDate: '2026-12-14T14:00:00Z',
                Status: {
                  Status: 'Delivered',
                  StatusType: 'DL',
                  StatusLocation: 'Delhi_South',
                  Instructions: 'Delivered to customer',
                  StatusDateTime: '2026-12-14T14:00:00Z',
                },
                Scans: [],
              },
            },
          ],
        });
      }
      if (url.includes('waybill=RVP-SYNC-2')) {
        return jsonResponse({
          ShipmentData: [
            {
              Shipment: {
                AWB: 'RVP-SYNC-2',
                ReferenceNo: 'RVP-TK10483',
                DeliveryDate: '2026-12-14T14:15:00Z',
                Status: {
                  Status: 'DTO',
                  StatusType: 'DL',
                  StatusLocation: 'Jaipur Warehouse',
                  Instructions: 'Delivered to Origin',
                  StatusDateTime: '2026-12-14T14:15:00Z',
                },
                Scans: [],
              },
            },
          ],
        });
      }
      return jsonResponse({ unexpected: url }, 404);
    });

    const scheduler = new DeliverySyncScheduler(
      deliveryService,
      delhiveryService,
      config as any,
    );
    const batchRes: any = await scheduler.runScheduledSync('interval');

    assert.equal(batchRes.forwardChecked, 1);
    assert.equal(batchRes.forwardUpdated, 1);
    assert.equal(batchRes.reverseChecked, 1);
    assert.equal(batchRes.reverseUpdated, 1);
    assert.equal(batchRes.failures.length, 0);
    assert.equal(orderStore[0].deliveryStatus, DeliveryStatus.DELIVERED);
    assert.equal(orderStore[0].orderStatus, OrderStatus.DELIVERED);
    assert.equal(orderStore[1].reverseDeliveryStatus, DeliveryStatus.DELIVERED);
    assert.equal(orderStore[1].orderStatus, OrderStatus.RETURNED);
    assert.equal(fetchCalls.length, 2);

    const schedStatus = scheduler.getStatus();
    assert.equal(schedStatus.intervalMinutes, 15);
    assert.ok(schedStatus.lastRunAt);
    scheduler.onModuleDestroy();

    // Cancelled Delhivery shipment with stale CONFIRMED orderStatus must be ineligible for re-dispatch and reconciled to CANCELLED
    orderStore[2].orderStatus = OrderStatus.CONFIRMED;
    orderStore[2].deliveryStatus = DeliveryStatus.CANCELLED;
    const cancelledElig = deliveryService.evaluateOrderEligibility(orderStore[2]);
    assert.equal(cancelledElig.eligible, false);
    assert.ok(cancelledElig.reasons.some((r) => r.toLowerCase().includes('cancelled')));

    await deliveryService.syncAllActiveShipments({ force: true });
    assert.equal(orderStore[2].orderStatus, OrderStatus.CANCELLED);
  });
});
