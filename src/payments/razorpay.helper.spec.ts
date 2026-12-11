import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'crypto';
import {
  isMockRazorpayConfig,
  reconcileMagicLineItems,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from './razorpay.helper';

describe('Razorpay Magic Checkout Helper', () => {
  it('identifies mock vs live Razorpay keys', () => {
    assert.equal(isMockRazorpayConfig(''), true);
    assert.equal(isMockRazorpayConfig('rzp_test_tohay_kids'), true);
    assert.equal(isMockRazorpayConfig('rzp_live_TwOAEZCbNluYE3'), false);
  });

  it('reconciles line items when shipping fee is added', () => {
    const res = reconcileMagicLineItems(
      [{ sku: 'TH-101', name: 'Kurta Set', price: 120000, offer_price: 120000, quantity: 1 }],
      129900,
    );
    assert.equal(res.line_items_total, 129900);
    assert.equal(res.line_items.length, 2);
    assert.equal(res.line_items[1].sku, 'SHIPPING_FEE');
    assert.equal(res.line_items[1].offer_price, 9900);
  });

  it('reconciles line items proportionally when coupon discount reduces total (including qty > 1)', () => {
    const res = reconcileMagicLineItems(
      [
        { sku: 'TH-101', name: 'Kurta Set', price: 120000, offer_price: 120000, quantity: 2 },
        { sku: 'TH-102', name: 'Lehenga', price: 150000, offer_price: 150000, quantity: 1 },
      ],
      351234,
    );
    const sum = res.line_items.reduce((acc, i) => acc + i.offer_price * i.quantity, 0);
    assert.equal(res.line_items_total, 351234);
    assert.equal(sum, 351234);
    for (const item of res.line_items) {
      assert.ok(item.price >= item.offer_price);
      assert.ok(item.offer_price >= 0);
    }
  });

  it('strictly rejects simulated_ signatures in live mode while verifying real HMAC signatures', () => {
    const secret = 'test_secret_123';
    const orderId = 'order_abc';
    const paymentId = 'pay_xyz';
    const validSig = crypto
      .createHmac('sha256', secret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    assert.equal(
      verifyRazorpaySignature({
        orderId,
        paymentId,
        signature: validSig,
        keySecret: secret,
        allowSimulated: false,
      }),
      true,
    );
    assert.equal(
      verifyRazorpaySignature({
        orderId,
        paymentId,
        signature: 'simulated_123',
        keySecret: secret,
        allowSimulated: false,
      }),
      false,
    );
    assert.equal(
      verifyRazorpaySignature({
        orderId,
        paymentId,
        signature: 'simulated_123',
        keySecret: secret,
        allowSimulated: true,
      }),
      true,
    );
  });

  it('verifies Razorpay webhook HMAC-SHA256 signatures', () => {
    const secret = 'webhook_secret_456';
    const rawBody = JSON.stringify({ event: 'payment.captured', payload: {} });
    const sig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    assert.equal(verifyRazorpayWebhookSignature(rawBody, sig, secret), true);
    assert.equal(verifyRazorpayWebhookSignature(rawBody, 'wrong_sig', secret), false);
  });
});
