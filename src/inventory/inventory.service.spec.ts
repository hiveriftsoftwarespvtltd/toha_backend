import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { StockAdjustmentType } from '../common/enums';
import { InventoryService } from './inventory.service';

describe('InventoryService dynamic size-wise stock & audit logs', () => {
  const makeInventoryService = (initialProducts: Record<string, any>[]) => {
    const logs: Record<string, any>[] = [];
    const products: Record<string, any>[] = initialProducts.map((p) => ({
      ...p,
      markModified() {},
      toObject() {
        const clone: Record<string, any> = { ...this };
        delete clone.markModified;
        delete clone.toObject;
        delete clone.save;
        return clone;
      },
      async save() {
        return this;
      },
    }));

    function InventoryLogMock(this: any, doc: Record<string, any>) {
      const saved = {
        ...doc,
        createdAt: new Date().toISOString(),
        async save() {
          logs.unshift(saved);
          return saved;
        },
      };
      return saved;
    }
    (InventoryLogMock as any).find = (query: Record<string, any> = {}) => {
      const filtered = logs.filter((l) => !query.productId || l.productId === query.productId);
      return {
        sort: () => ({
          limit: (n: number) => ({ exec: async () => filtered.slice(0, n) }),
          exec: async () => filtered,
        }),
      };
    };

    const productModelMock: any = {
      find: () => ({
        select: () => ({
          sort: () => ({ exec: async () => products }),
        }),
      }),
      findOne: (query: Record<string, any>) => ({
        exec: async () => products.find((p) => p.id === query.id) || null,
      }),
    };

    const service = new InventoryService(InventoryLogMock as any, productModelMock);
    return { service, products, logs };
  };

  it('adjusts size-wise variant stock, syncs availability + total stock, and records audit logs', async () => {
    const { service, products, logs } = makeInventoryService([
      {
        id: 'TH-3886',
        name: 'Cream Floral Printed Anarkali',
        category: 'Girls',
        price: 2000,
        stock: 20,
        lowStockThreshold: 5,
        sizeVariants: [
          { size: '18', price: 2000, stock: 12, isAvailable: true },
          { size: '20', price: 2000, stock: 8, isAvailable: true },
        ],
      },
    ]);

    // 1. Reduce size 20 to 0 via mode='set'
    const zeroed = await service.adjustStock('TH-3886', 0, 'Damaged Stock Return', {
      size: '20',
      mode: 'set',
      exactStock: 0,
      lowStockThreshold: 6,
    });

    assert.equal(zeroed.product.stock, 12);
    assert.equal(zeroed.product.lowStockThreshold, 6);
    const v20 = zeroed.product.sizeVariants.find((v: any) => v.size === '20');
    assert.equal(v20.stock, 0);
    assert.equal(v20.isAvailable, false);
    assert.equal(logs[0].size, '20');
    assert.equal(logs[0].previousStock, 8);
    assert.equal(logs[0].adjustment, -8);
    assert.equal(logs[0].newStock, 0);
    assert.equal(logs[0].type, StockAdjustmentType.REMOVE);

    // 2. Restock size 20 by +10
    const restocked = await service.adjustStock('TH-3886', 10, 'New Shipment Arrival', {
      size: '20',
      mode: 'delta',
    });
    assert.equal(restocked.product.stock, 22);
    assert.equal(restocked.product.sizeVariants.find((v: any) => v.size === '20').isAvailable, true);
    assert.equal(logs[0].type, StockAdjustmentType.ADD);
    assert.equal(logs.length, 2);

    // 3. Reject unknown size
    await assert.rejects(
      () => service.adjustStock('TH-3886', 5, 'Test', { size: '99' }),
      BadRequestException,
    );
  });

  it('uses per-product lowStockThreshold for low-stock alerts', async () => {
    const { service } = makeInventoryService([
      { id: 'P1', name: 'Item Low', price: 1000, stock: 7, lowStockThreshold: 10, sizeVariants: [] },
      { id: 'P2', name: 'Item Healthy', price: 1000, stock: 25, lowStockThreshold: 10, sizeVariants: [] },
    ]);

    const low = await service.getLowStockProducts();
    assert.equal(low.length, 1);
    assert.equal(low[0].id, 'P1');
  });
});
