import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DeliveryStatus, OrderStatus } from '../common/enums';
import { ReviewsService } from './reviews.service';

describe('ReviewsService after-delivery verified reviews', () => {
  const createReviewsService = ({
    products = [],
    orders = [],
    users = [],
    reviews = [],
  }: {
    products?: Record<string, any>[];
    orders?: Record<string, any>[];
    users?: Record<string, any>[];
    reviews?: Record<string, any>[];
  }) => {
    function ReviewModelMock(this: any, doc: Record<string, any>) {
      const savedDoc = {
        ...doc,
        createdAt: new Date().toISOString(),
        async save() {
          reviews.push(savedDoc);
          return savedDoc;
        },
      };
      return savedDoc;
    }

    (ReviewModelMock as any).find = (query: Record<string, any> = {}) => {
      const filtered = reviews.filter((r) => {
        if (query.productId && r.productId !== query.productId) return false;
        if (query.status && r.status !== query.status) return false;
        if (query.user && String(r.user) !== String(query.user)) return false;
        return true;
      });
      return {
        sort: () => ({ exec: async () => filtered }),
        exec: async () => filtered,
      };
    };

    (ReviewModelMock as any).findOne = (query: Record<string, any> = {}) => ({
      exec: async () =>
        reviews.find(
          (r) =>
            (!query.productId || r.productId === query.productId) &&
            (!query.user || String(r.user) === String(query.user)),
        ) || null,
    });

    const productModelMock: any = {
      findOne: (query: Record<string, any>) => ({
        exec: async () => products.find((p) => p.id === query.id) || null,
      }),
      findById: (id: string) => ({
        exec: async () => products.find((p) => String(p._id) === String(id)) || null,
      }),
      findOneAndUpdate: (query: Record<string, any>, update: Record<string, any>) => ({
        exec: async () => {
          const target = products.find((p) => p.id === query.id);
          if (target) Object.assign(target, update);
          return target || null;
        },
      }),
    };

    const orderModelMock: any = {
      find: (query: Record<string, any>) => {
        const andClauses = Array.isArray(query?.$and) ? query.$and : [];
        const deliveredClauses = andClauses[1]?.$or || [];
        const ownerClauses = andClauses[0]?.$or || [];

        const matched = orders.filter((o) => {
          const isDelivered = deliveredClauses.some((c: any) => {
            if (c.orderStatus instanceof RegExp) return c.orderStatus.test(String(o.orderStatus || ''));
            if (c.deliveryStatus instanceof RegExp) return c.deliveryStatus.test(String(o.deliveryStatus || ''));
            return false;
          });
          if (!isDelivered) return false;

          return ownerClauses.some((oc: any) => {
            if (oc.user !== undefined) return String(o.user || '') === String(oc.user);
            return false;
          });
        });

        return {
          sort: () => ({ exec: async () => matched }),
        };
      },
    };

    const userModelMock: any = {
      findById: (id: string) => ({
        exec: async () => users.find((u) => String(u._id) === String(id)) || null,
      }),
    };

    const service = new ReviewsService(
      ReviewModelMock as any,
      productModelMock,
      orderModelMock,
      userModelMock,
    );

    return { service, products, reviews };
  };

  it('blocks review submission unless the user has a DELIVERED order for the product', async () => {
    const userId = '507f1f77bcf86cd799439011';
    const { service } = createReviewsService({
      products: [{ _id: '607f1f77bcf86cd799439001', id: 'TH-1001', name: 'Festive Kurta' }],
      users: [{ _id: userId, name: 'Parent One', email: 'p1@example.com' }],
      orders: [
        {
          id: 'TK1001',
          user: userId,
          orderStatus: OrderStatus.PROCESSING,
          deliveryStatus: DeliveryStatus.IN_TRANSIT,
          items: [{ productId: 'TH-1001', qty: 1 }],
        },
      ],
    });

    const eligibility = await service.getReviewEligibility(userId, 'TH-1001');
    assert.equal(eligibility.canReview, false);
    assert.equal(eligibility.hasDeliveredPurchase, false);

    await assert.rejects(
      () =>
        service.createReview(userId, 'Parent One', {
          productId: 'TH-1001',
          rating: 5,
          comment: 'Trying before delivery',
        }),
      ForbiddenException,
    );
  });

  it('accepts review after delivery, updates product rating/count, and prevents duplicate reviews', async () => {
    const userId = '507f1f77bcf86cd799439022';
    const { service, products, reviews } = createReviewsService({
      products: [
        { _id: '607f1f77bcf86cd799439002', id: 'TH-1002', name: 'Silk Lehenga', rating: 5, reviewsCount: 0 },
      ],
      users: [{ _id: userId, name: 'Ananya', email: 'ananya@example.com' }],
      orders: [
        {
          id: 'TK1002',
          user: userId,
          orderStatus: OrderStatus.DELIVERED,
          deliveryStatus: DeliveryStatus.DELIVERED,
          items: [{ productId: 'TH-1002', qty: 1 }],
        },
      ],
    });

    const preElig = await service.getReviewEligibility(userId, 'TH-1002');
    assert.equal(preElig.canReview, true);
    assert.equal(preElig.hasDeliveredPurchase, true);

    const saved = await service.createReview(userId, 'Ananya', {
      productId: 'TH-1002',
      rating: 4,
      title: 'Lovely embroidery',
      comment: 'Soft cotton lining and comfortable festive fit!',
    });

    assert.equal(saved.status, 'Approved');
    assert.equal(saved.isVerifiedPurchase, true);
    assert.equal(reviews.length, 1);
    assert.equal(products[0].rating, 4);
    assert.equal(products[0].reviewsCount, 1);

    const postElig = await service.getReviewEligibility(userId, 'TH-1002');
    assert.equal(postElig.canReview, false);
    assert.equal(postElig.alreadyReviewed, true);

    await assert.rejects(
      () =>
        service.createReview(userId, 'Ananya', {
          productId: 'TH-1002',
          rating: 5,
          comment: 'Duplicate review attempt',
        }),
      BadRequestException,
    );
  });
});
