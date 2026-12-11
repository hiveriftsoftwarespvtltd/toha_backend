import * as crypto from 'crypto';

export interface MagicLineItem {
  sku: string;
  variant_id?: string;
  name: string;
  description?: string;
  price: number;
  offer_price: number;
  quantity: number;
  image_url?: string;
}

export function isMockRazorpayConfig(keyId?: string): boolean {
  const normalized = String(keyId || '').trim();
  return !normalized || normalized.includes('test_tohay');
}

/**
 * Verifies a Razorpay checkout payment signature using HMAC-SHA256.
 * Simulated signatures are only permitted when running with mock/test fallback keys.
 */
export function verifyRazorpaySignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string;
  allowSimulated?: boolean;
}): boolean {
  const { orderId, paymentId, signature, keySecret, allowSimulated = false } = params;

  if (!orderId || !paymentId || !signature) {
    return false;
  }

  if (allowSimulated && signature.startsWith('simulated_')) {
    return true;
  }

  const generated = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(generated, 'utf8');
  const receivedBuf = Buffer.from(signature, 'utf8');

  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Verifies a Razorpay Webhook X-Razorpay-Signature header against the raw JSON body.
 */
export function verifyRazorpayWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  webhookSecret: string,
): boolean {
  if (!rawBody || !signatureHeader || !webhookSecret) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader.trim(), 'utf8');

  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Normalizes and reconciles Magic Checkout line_items so that:
 *   sum(item.offer_price * item.quantity) === targetAmountInPaise
 *   and every item satisfies price >= offer_price >= 0.
 * Razorpay Magic Checkout rejects orders if line_items_total mismatches the sum of offer_price * qty.
 */
export function reconcileMagicLineItems(
  rawLineItems: any[],
  targetAmountInPaise: number,
): { line_items: MagicLineItem[]; line_items_total: number } {
  const normalized: MagicLineItem[] = rawLineItems
    .map((item, idx) => {
      const qty = Math.max(1, Math.round(Number(item?.quantity || item?.qty || 1)));
      const basePrice = Math.max(0, Math.round(Number(item?.price ?? item?.amount ?? 0)));
      const offerPrice = Math.max(
        0,
        Math.round(Number(item?.offer_price ?? item?.price ?? item?.amount ?? 0)),
      );
      const effectivePrice = Math.max(basePrice, offerPrice);

      const cleanItem: MagicLineItem = {
        sku: String(item?.sku || item?.productId || `TH-${idx + 1}`).slice(0, 64),
        variant_id: String(item?.variant_id || item?.size || 'Standard').slice(0, 64),
        name: String(item?.name || 'Kids Festive Outfit').slice(0, 128),
        description: String(item?.description || 'Tohay Kids Festive Wear').slice(0, 256),
        price: effectivePrice,
        offer_price: offerPrice,
        quantity: qty,
      };

      if (item?.image_url && /^https?:\/\//i.test(String(item.image_url))) {
        cleanItem.image_url = String(item.image_url);
      }

      return cleanItem;
    })
    .filter((item) => item.quantity > 0);

  if (normalized.length === 0) {
    return { line_items: [], line_items_total: targetAmountInPaise };
  }

  let currentSum = normalized.reduce((sum, item) => sum + item.offer_price * item.quantity, 0);

  if (targetAmountInPaise > currentSum) {
    const diff = targetAmountInPaise - currentSum;
    normalized.push({
      sku: 'SHIPPING_FEE',
      variant_id: 'standard',
      name: 'Standard Delivery Charge',
      description: 'Shipping & Handling',
      price: diff,
      offer_price: diff,
      quantity: 1,
    });
    currentSum = targetAmountInPaise;
  } else if (targetAmountInPaise < currentSum && currentSum > 0) {
    // Proportionally distribute storefront discounts across item offer_price values
    let scaledSum = 0;
    for (const item of normalized) {
      const scaledUnit = Math.max(
        0,
        Math.floor((item.offer_price * targetAmountInPaise) / currentSum),
      );
      item.offer_price = scaledUnit;
      item.price = Math.max(item.price, scaledUnit);
      scaledSum += scaledUnit * item.quantity;
    }

    let remainder = targetAmountInPaise - scaledSum;
    if (remainder !== 0) {
      const singleQtyItem = normalized.find(
        (item) => item.quantity === 1 && item.offer_price + remainder >= 0,
      );
      if (singleQtyItem) {
        singleQtyItem.offer_price += remainder;
        singleQtyItem.price = Math.max(singleQtyItem.price, singleQtyItem.offer_price);
      } else {
        // Split 1 unit from the first item so exact paise sum matches without rounding drift
        const first = normalized[0];
        if (first.quantity > 1 && first.offer_price + remainder >= 0) {
          first.quantity -= 1;
          normalized.push({
            ...first,
            variant_id: `${first.variant_id || 'Standard'}-adj`,
            offer_price: first.offer_price + remainder,
            price: Math.max(first.price, first.offer_price + remainder),
            quantity: 1,
          });
        }
      }
    }
  }

  const finalSum = normalized.reduce((sum, item) => sum + item.offer_price * item.quantity, 0);
  return {
    line_items: normalized,
    line_items_total: finalSum,
  };
}
