export interface DeliveryPricingConfig {
  freeShippingThreshold: number;
  standardShippingFee: number;
}

export interface PricedLineInput {
  baseUnitPrice: number;
  qty: number;
}

export interface PricedLineResult {
  baseUnitPrice: number;
  baseLineTotal: number;
  deliveryShare: number;
  effectiveUnitPrice: number;
  effectiveLineTotal: number;
  qty: number;
}

export interface DeliveryInclusivePricingResult {
  items: PricedLineResult[];
  baseSubtotal: number;
  includedDeliveryCharge: number;
  subtotal: number;
  shippingFee: number;
  freeShippingThreshold: number;
  standardShippingFee: number;
}

const DEFAULT_FREE_SHIPPING_THRESHOLD = 1499;
const DEFAULT_STANDARD_SHIPPING_FEE = 99;

export function calculateDeliveryInclusivePricing(
  items: PricedLineInput[],
  config?: Partial<DeliveryPricingConfig>,
): DeliveryInclusivePricingResult {
  const freeShippingThreshold =
    config?.freeShippingThreshold !== undefined &&
    config?.freeShippingThreshold !== null &&
    Number.isFinite(Number(config.freeShippingThreshold))
      ? Math.max(0, Number(config.freeShippingThreshold))
      : DEFAULT_FREE_SHIPPING_THRESHOLD;

  const standardShippingFee =
    config?.standardShippingFee !== undefined &&
    config?.standardShippingFee !== null &&
    Number.isFinite(Number(config.standardShippingFee))
      ? Math.max(0, Number(config.standardShippingFee))
      : DEFAULT_STANDARD_SHIPPING_FEE;

  const normalized = items.map((item) => {
    const qty = Math.max(1, Number(item.qty) || 1);
    const baseUnitPrice = Math.max(0, Number(item.baseUnitPrice) || 0);
    const baseLineTotal = baseUnitPrice * qty;
    return { baseUnitPrice, qty, baseLineTotal };
  });

  const baseSubtotal = normalized.reduce((sum, item) => sum + item.baseLineTotal, 0);

  // Reuse existing per-order shipping threshold rule
  const includedDeliveryCharge =
    baseSubtotal > 0 && baseSubtotal < freeShippingThreshold ? standardShippingFee : 0;

  let remainingDelivery = includedDeliveryCharge;
  const pricedItems: PricedLineResult[] = normalized.map((item, idx) => {
    let deliveryShare = 0;
    if (includedDeliveryCharge > 0 && baseSubtotal > 0) {
      if (idx === normalized.length - 1) {
        deliveryShare = remainingDelivery;
      } else {
        deliveryShare = Math.round((includedDeliveryCharge * item.baseLineTotal) / baseSubtotal);
        deliveryShare = Math.min(deliveryShare, remainingDelivery);
        remainingDelivery -= deliveryShare;
      }
    }
    const effectiveLineTotal = item.baseLineTotal + deliveryShare;
    const effectiveUnitPrice = Number((effectiveLineTotal / item.qty).toFixed(2));
    return {
      baseUnitPrice: item.baseUnitPrice,
      baseLineTotal: item.baseLineTotal,
      deliveryShare,
      effectiveUnitPrice,
      effectiveLineTotal,
      qty: item.qty,
    };
  });

  const subtotal = baseSubtotal + includedDeliveryCharge;

  return {
    items: pricedItems,
    baseSubtotal,
    includedDeliveryCharge,
    subtotal,
    shippingFee: 0,
    freeShippingThreshold,
    standardShippingFee,
  };
}
