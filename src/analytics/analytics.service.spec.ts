import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { OrderStatus } from '../common/enums';
import { AnalyticsService } from './analytics.service';

describe('AnalyticsService 100% live calculation (zero static fallbacks)', () => {
  const createAnalyticsService = ({
    orders = [],
    products = [],
    customerCount = 0,
  }: {
    orders?: Record<string, any>[];
    products?: Record<string, any>[];
    customerCount?: number;
  }) => {
    const orderModelMock: any = {
      find: () => ({
        sort: () => ({
          lean: () => ({ exec: async () => orders }),
        }),
      }),
    };
    const productModelMock: any = {
      find: () => ({
        lean: () => ({ exec: async () => products }),
      }),
    };
    const userModelMock: any = {
      countDocuments: () => ({ exec: async () => customerCount }),
    };

    return new AnalyticsService(orderModelMock, productModelMock, userModelMock);
  };

  it('returns exact zeroes and empty arrays when store has no orders/sales (never hardcoded demo data)', async () => {
    const service = createAnalyticsService({
      orders: [],
      products: [{ id: 'P1', category: 'Girls', price: 2000, stock: 50, lowStockThreshold: 10 }],
      customerCount: 0,
    });

    const data = await service.getDashboardOverview();
    assert.equal(data.totalRevenue, 0);
    assert.equal(data.totalOrders, 0);
    assert.equal(data.totalCustomers, 0);
    assert.equal(data.deliveredOrders, 0);
    assert.equal(data.cancelledOrders, 0);
    assert.equal(data.refundAmountTotal, 0);
    assert.equal(data.averageOrderValue, 0);
    assert.deepEqual(data.categorySales, []);
    assert.deepEqual(data.paymentMethodSplit, []);
  });

  it('computes categorySales strictly from active order items and separates cancelled refunds', async () => {
    const nowIso = new Date().toISOString();
    const service = createAnalyticsService({
      customerCount: 3,
      products: [
        { id: 'TH-1', category: 'Girls', price: 2000, stock: 50, lowStockThreshold: 10 },
        { id: 'TH-2', category: 'Boys', price: 1500, stock: 3, lowStockThreshold: 5 },
      ],
      orders: [
        {
          id: 'TK1',
          orderStatus: OrderStatus.DELIVERED,
          paymentMethod: 'Razorpay Magic Checkout',
          totalAmount: 2000,
          createdAt: nowIso,
          items: [{ productId: 'TH-1', price: 2000, qty: 1 }],
        },
        {
          id: 'TK2',
          orderStatus: OrderStatus.CANCELLED,
          paymentMethod: 'Razorpay Magic Checkout',
          totalAmount: 1500,
          createdAt: nowIso,
          items: [{ productId: 'TH-2', price: 1500, qty: 1 }],
        },
      ],
    });

    const data = await service.getDashboardOverview();
    assert.equal(data.totalRevenue, 2000);
    assert.equal(data.refundAmountTotal, 1500);
    assert.equal(data.deliveredOrders, 1);
    assert.equal(data.cancelledOrders, 1);
    assert.equal(data.lowStockProducts.length, 1);
    assert.equal(data.lowStockProducts[0].id, 'TH-2');
    assert.deepEqual(data.categorySales, [{ category: 'Girls', sales: 2000, percentage: 100 }]);
  });
});
