import type { CartLine } from "./types";

export type CouponRow = {
  id: string;
  code: string;
  title: string;
  description: string | null;
  discount_type: string;
  discount_value: number;
  min_order: number;
  max_discount: number | null;
  is_active: boolean;
  starts_at?: string | null;
  ends_at?: string | null;
  banner_url?: string | null;
};

export type SiteProfile = {
  store_name: string;
  about_text: string;
  address: string;
  phone: string;
};

export type StoreSettings = {
  delivery_fee: number;
  free_delivery_above: number;
  tax_rate: number;
  maintenance_mode: boolean;
  support_phone: string;
  support_email: string;
  site_profile: SiteProfile;
  payment_gateway?: {
    provider: string;
    enabled_methods?: string[];
  };
};

export const DEFAULT_SETTINGS: StoreSettings = {
  delivery_fee: 40,
  free_delivery_above: 499,
  tax_rate: 5,
  maintenance_mode: false,
  support_phone: "+91 93908 72628",
  support_email: "care@srimahalakshmistores.in",
  payment_gateway: { provider: "demo", enabled_methods: ["cod"] },
  site_profile: {
    store_name: "Sri Mahalakshmi Stores",
    about_text:
      "A family-run grocery and pooja essentials store serving Chennai homes since 1994 — now delivering staples, oils, dry fruits and ritual supplies to your door.",
    address: "T. Nagar, Chennai 600017",
    phone: "+91 90000 12345",
  },
};

type PriceTierRow = { min_qty: number; max_qty: number; unit_price: number };

function normalizeTiers(
  raw: Array<{ min_qty?: number; max_qty?: number; unit_price?: number }> | null | undefined,
): PriceTierRow[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t) => ({
      min_qty: Number(t.min_qty || 1),
      max_qty: Number(t.max_qty || 999),
      unit_price: Number(t.unit_price || 0),
    }))
    .filter((t) => t.min_qty >= 1 && t.max_qty >= t.min_qty && t.unit_price > 0)
    .sort((a, b) => a.min_qty - b.min_qty || a.max_qty - b.max_qty);
}

/**
 * Effective unit price of a cart line, mirroring backend `unit_price_for_qty`:
 * variant tiers win; otherwise product tiers scaled to the variant price; else base price.
 */
export function lineUnitPrice(line: CartLine) {
  const product = line.product;
  const variant = line.variant ?? null;
  const base = Number(variant?.price ?? product.price);
  const variantTiers = normalizeTiers(variant?.price_tiers);
  const productTiers = normalizeTiers(product.price_tiers);
  let tiers = variantTiers.length > 0 ? variantTiers : productTiers;

  if (variant && tiers.length > 0 && variantTiers.length === 0) {
    const cover = tiers.find((t) => t.min_qty <= 1 && 1 <= t.max_qty);
    const reference = cover ? cover.unit_price : tiers[0].unit_price;
    if (reference > 0) {
      const ratio = base / reference;
      if (Math.abs(ratio - 1) >= 0.0001) {
        tiers = tiers.map((t) => ({ ...t, unit_price: Math.round(t.unit_price * ratio * 100) / 100 }));
      }
    }
  }

  const qty = Math.max(1, Math.floor(Number(line.quantity) || 1));
  const hit = tiers.find((t) => qty >= t.min_qty && qty <= t.max_qty);
  return hit ? hit.unit_price : base;
}

export function cartSubtotal(lines: CartLine[]) {
  return lines.reduce((sum, l) => sum + lineUnitPrice(l) * l.quantity, 0);
}

export function couponError(coupon: CouponRow, subtotal: number): string | null {
  if (!coupon.is_active) return "This coupon is no longer active.";
  if (coupon.starts_at && new Date(coupon.starts_at) > new Date()) return "This coupon isn't live yet.";
  if (coupon.ends_at && new Date(coupon.ends_at) < new Date()) return "This coupon has expired.";
  if (subtotal < Number(coupon.min_order))
    return `Add ₹${Math.ceil(Number(coupon.min_order) - subtotal)} more to use ${coupon.code}.`;
  return null;
}

export type PriceBreakdown = {
  subtotal: number;
  discount: number;
  deliveryFee: number;
  tax: number;
  total: number;
  freeShipping: boolean;
  amountToFreeDelivery: number;
};

export function computeTotals({
  subtotal,
  coupon,
  settings,
}: {
  subtotal: number;
  coupon?: CouponRow | null;
  settings: StoreSettings;
}): PriceBreakdown {
  let discount = 0;
  let freeShipping = false;

  if (coupon && !couponError(coupon, subtotal)) {
    if (coupon.discount_type === "percent") {
      discount = (subtotal * Number(coupon.discount_value)) / 100;
      if (coupon.max_discount) discount = Math.min(discount, Number(coupon.max_discount));
    } else if (coupon.discount_type === "flat") {
      discount = Number(coupon.discount_value);
    } else if (coupon.discount_type === "free_shipping") {
      freeShipping = true;
    }
  }
  discount = Math.min(Math.round(discount), subtotal);

  const base = subtotal - discount;
  const qualifies = subtotal >= settings.free_delivery_above || subtotal === 0;
  const deliveryFee = freeShipping || qualifies ? 0 : settings.delivery_fee;
  const tax = Math.round((base * settings.tax_rate) / 100);

  return {
    subtotal,
    discount,
    deliveryFee,
    tax,
    total: base + deliveryFee + tax,
    freeShipping: deliveryFee === 0,
    amountToFreeDelivery: Math.max(0, settings.free_delivery_above - subtotal),
  };
}

/* ----------------------------- DELIVERY SLOTS ---------------------------- */

export type DeliverySlot = { id: string; day: string; window: string; label: string; soon?: boolean };

export function deliverySlots(now = new Date()): DeliverySlot[] {
  const hour = now.getHours();
  const windows = [
    { window: "8:00 AM – 11:00 AM", from: 8 },
    { window: "11:00 AM – 2:00 PM", from: 11 },
    { window: "2:00 PM – 5:00 PM", from: 14 },
    { window: "5:00 PM – 9:00 PM", from: 17 },
  ];
  const slots: DeliverySlot[] = [
    { id: "express", day: "Today", window: "Within 90 minutes", label: "Today · Express", soon: true },
  ];
  for (const w of windows) {
    if (w.from > hour + 1) {
      slots.push({ id: `today-${w.from}`, day: "Today", window: w.window, label: `Today · ${w.window}` });
    }
  }
  for (const w of windows) {
    slots.push({
      id: `tomorrow-${w.from}`,
      day: "Tomorrow",
      window: w.window,
      label: `Tomorrow · ${w.window}`,
    });
  }
  return slots;
}

export type PaymentMethod = {
  id: string;
  label: string;
  hint: string;
  available: boolean;
};

export const PAYMENT_METHODS: PaymentMethod[] = [
  { id: "cod", label: "Cash on delivery", hint: "Pay the delivery partner", available: true },
  { id: "upi", label: "UPI", hint: "GPay, PhonePe, Paytm", available: true },
  { id: "card", label: "Credit / Debit card", hint: "Visa, Mastercard, RuPay", available: true },
  { id: "netbanking", label: "Net banking", hint: "All major banks", available: true },
  { id: "wallet", label: "Store wallet", hint: "Use your balance", available: true },
];

/** Short badge text for a coupon, e.g. "15% OFF", "₹100 OFF", "FREE SHIP". */
export function couponLabel(c: CouponRow): string {
  if (c.discount_type === "percent") return `${Number(c.discount_value)}% OFF`;
  if (c.discount_type === "free_shipping") return "FREE SHIP";
  return `₹${Number(c.discount_value)} OFF`;
}
