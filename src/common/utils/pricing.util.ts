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

const DEFAULT_FREE_SHIPPING_THRESHOLD = 1500;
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

  // Separate shipping charge applied strictly below the free-shipping threshold (₹1,500+ FREE)
  const shippingFee =
    baseSubtotal > 0 && baseSubtotal < freeShippingThreshold ? standardShippingFee : 0;

  const pricedItems: PricedLineResult[] = normalized.map((item) => ({
    baseUnitPrice: item.baseUnitPrice,
    baseLineTotal: item.baseLineTotal,
    deliveryShare: 0,
    effectiveUnitPrice: item.baseUnitPrice,
    effectiveLineTotal: item.baseLineTotal,
    qty: item.qty,
  }));

  const subtotal = baseSubtotal;

  return {
    items: pricedItems,
    baseSubtotal,
    includedDeliveryCharge: 0,
    subtotal,
    shippingFee,
    freeShippingThreshold,
    standardShippingFee,
  };
}
