import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { calculateDeliveryInclusivePricing } from './pricing.util';

describe('pricing.util shipping threshold & breakdown', () => {
  it('charges ₹99 shipping below ₹1,500 without inflating item prices', () => {
    const res = calculateDeliveryInclusivePricing([{ baseUnitPrice: 1, qty: 1 }]);
    assert.equal(res.freeShippingThreshold, 1500);
    assert.equal(res.baseSubtotal, 1);
    assert.equal(res.subtotal, 1);
    assert.equal(res.includedDeliveryCharge, 0);
    assert.equal(res.shippingFee, 99);
    assert.equal(res.items[0].effectiveUnitPrice, 1);
    assert.equal(res.items[0].deliveryShare, 0);

    const belowEdge = calculateDeliveryInclusivePricing([{ baseUnitPrice: 1499, qty: 1 }]);
    assert.equal(belowEdge.shippingFee, 99);
  });

  it('unlocks FREE shipping at ₹1,500 and above', () => {
    const exact = calculateDeliveryInclusivePricing([{ baseUnitPrice: 1500, qty: 1 }]);
    assert.equal(exact.shippingFee, 0);
    assert.equal(exact.subtotal, 1500);

    const above = calculateDeliveryInclusivePricing([{ baseUnitPrice: 2000, qty: 1 }]);
    assert.equal(above.shippingFee, 0);
  });
});
