import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Clock, CreditCard, Loader2, MapPin, ShieldCheck, Truck } from "lucide-react";
import { toast } from "sonner";
import { useCart, useSession } from "@/hooks/use-shop";
import { useStorefront } from "@/hooks/use-storefront";
import { getAddresses, placeOrder } from "@/lib/shop.functions";
import { getMyVerification, getMyVerificationClient } from "@/lib/account.functions";
import { createPaymentIntent, verifyPayment } from "@/lib/platform.functions";
import { useNativeFn } from "@/hooks/use-admin-fn";
import { PageShell, TopBar } from "@/components/page-shell";
import { FulfilmentMap } from "@/components/fulfilment-map";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatINR } from "@/lib/format";
import {
  cartSubtotal,
  computeTotals,
  couponError,
  deliverySlots,
  lineUnitPrice,
  PAYMENT_METHODS,
} from "@/lib/commerce";
import { useAppliedCoupon } from "@/lib/client-store";
import { trackJourney } from "@/lib/analytics";
import type { Address } from "@/lib/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/checkout")({
  head: () => ({
    meta: [
      { title: "Checkout — Sri Mahalakshmi Stores" },
      { name: "description", content: "Confirm your delivery address, slot and payment method." },
      { property: "og:title", content: "Checkout — Sri Mahalakshmi Stores" },
      { property: "og:description", content: "Cash on delivery checkout." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: CheckoutPage,
});

type RazorpaySuccessResponse = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};

type RazorpayOptions = {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  prefill?: { name?: string; email?: string; contact?: string };
  theme?: { color?: string };
  modal?: { ondismiss?: () => void };
  handler: (response: RazorpaySuccessResponse) => void;
};

type RazorpayInstance = {
  open: () => void;
  on: (event: string, handler: (response: unknown) => void) => void;
};

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => RazorpayInstance;
  }
}

function loadRazorpayCheckout(): Promise<boolean> {
  return new Promise((resolve) => {
    if (window.Razorpay) {
      resolve(true);
      return;
    }
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(Boolean(window.Razorpay));
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

function CheckoutPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { session, user } = useSession();
  const { data: lines } = useCart();
  const { settings, coupons } = useStorefront();
  const { code: appliedCode, clear: clearCoupon } = useAppliedCoupon();
  const fetchAddresses = getAddresses;
  const submit = placeOrder;
  const [addressId, setAddressId] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const slots = useMemo(() => deliverySlots(), []);
  const [slotId, setSlotId] = useState(slots[0]?.id ?? "express");
  const [payment, setPayment] = useState("cod");

  const fetchVerification = useNativeFn(getMyVerification, getMyVerificationClient);
  const { data: verification } = useQuery({
    queryKey: ["my-verification"],
    queryFn: () => fetchVerification(),
    enabled: !!session,
  });
  const verified = verification?.verification_status === "verified";

  const { data: addresses } = useQuery({
    queryKey: ["addresses"],
    queryFn: () => fetchAddresses() as Promise<Address[]>,
    enabled: !!session,
  });

  useEffect(() => {
    void trackJourney({ eventType: "checkout" });
  }, []);

  useEffect(() => {
    if (!addressId && addresses?.length) {
      setAddressId((addresses.find((a) => a.is_default) ?? addresses[0]).id);
    }
  }, [addresses, addressId]);

  const items = lines ?? [];
  const enabledPaymentMethods = settings.payment_gateway?.enabled_methods;
  const availablePaymentMethods = useMemo(() => {
    const methods = PAYMENT_METHODS.filter((m) =>
      enabledPaymentMethods ? enabledPaymentMethods.includes(m.id) : m.id === "cod",
    );
    return methods.length ? methods : PAYMENT_METHODS.filter((m) => m.id === "cod");
  }, [enabledPaymentMethods]);

  useEffect(() => {
    if (!availablePaymentMethods.some((m) => m.id === payment)) {
      setPayment(availablePaymentMethods[0]?.id ?? "cod");
    }
  }, [availablePaymentMethods, payment]);

  const selectedAddress = addresses?.find((a) => a.id === addressId) ?? null;
  const subtotal = cartSubtotal(items);
  const coupon = coupons.find((c) => c.code === appliedCode) ?? null;
  const validCoupon = coupon && !couponError(coupon, subtotal) ? coupon : null;
  const totals = computeTotals({ subtotal, coupon: validCoupon, settings });
  const slot = slots.find((s) => s.id === slotId) ?? slots[0];

  const orderMutation = useMutation({
    mutationFn: async () => {
      const res = await submit({
        data: {
          addressId: addressId!,
          notes: notes || undefined,
          couponCode: validCoupon?.code,
          deliverySlot: slot?.label,
          paymentMethod: payment,
        },
      });

      if (payment === "cod") return res;

      try {
        const intent = (await createPaymentIntent({
          data: { order_id: res.id, method: payment },
        })) as {
          gateway?: string;
          order_id?: string;
          payment_id?: string;
          key_id?: string;
          amount?: number;
          currency?: string;
        };

        const keyId = intent.key_id;
        const gatewayOrderId = intent.order_id;
        const paymentId = intent.payment_id;
        const amount = intent.amount;
        if (
          intent.gateway !== "razorpay" ||
          !keyId ||
          !gatewayOrderId ||
          !paymentId ||
          !amount
        ) {
          throw new Error("Online payment is not configured for this store yet.");
        }

        const loaded = await loadRazorpayCheckout();
        const RazorpayCtor = window.Razorpay;
        if (!loaded || !RazorpayCtor) {
          throw new Error("Could not load the secure payment window.");
        }

        const response = await new Promise<RazorpaySuccessResponse>((resolve, reject) => {
          const razorpay = new RazorpayCtor({
            key: keyId,
            amount,
            currency: intent.currency || "INR",
            name: settings.site_profile.store_name || "Sri Mahalakshmi Stores",
            description: `Order ${res.orderNumber}`,
            order_id: gatewayOrderId,
            prefill: {
              name: selectedAddress?.recipient_name || user?.full_name || undefined,
              email: user?.email || undefined,
              contact: selectedAddress?.phone || user?.phone || undefined,
            },
            theme: { color: "#2f6b4f" },
            modal: {
              ondismiss: () => reject(new Error("Payment was cancelled.")),
            },
            handler: (paymentResponse) => resolve(paymentResponse),
          });
          razorpay.on("payment.failed", () => reject(new Error("Payment failed. Please try again.")));
          razorpay.open();
        });

        await verifyPayment({
          data: {
            payment_id: paymentId,
            gateway_order_id: response.razorpay_order_id,
            gateway_payment_id: response.razorpay_payment_id,
            signature: response.razorpay_signature,
          },
        });

        return { ...res, paymentCompleted: true };
      } catch (e) {
        const message = e instanceof Error ? e.message : "Payment could not be completed.";
        toast.error(`${message} Order ${res.orderNumber} is saved and awaiting payment.`);
        return { ...res, paymentPending: true };
      }
    },
    onSuccess: (res) => {
      clearCoupon();
      queryClient.invalidateQueries({ queryKey: ["cart"] });
      queryClient.invalidateQueries({ queryKey: ["orders"] });
      if (!("paymentPending" in res && res.paymentPending)) {
        toast.success(
          "paymentCompleted" in res && res.paymentCompleted
            ? `Payment successful. Order ${res.orderNumber} placed!`
            : `Order ${res.orderNumber} placed!`,
        );
      }
      navigate({ to: "/orders/$id", params: { id: res.id } });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <PageShell withCartBar={false}>
      <TopBar title="Checkout" subtitle="Secure & simple" />

      {verification && !verified && (
        <section className="px-4 pt-4">
          <div className="flex gap-3 rounded-2xl border border-accent/50 bg-accent/10 p-4">
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-accent-foreground" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">
                {verification.verification_status === "submitted"
                  ? "Pending review"
                  : "Verify your account to order"}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {verification.verification_status === "submitted"
                  ? "Our team is checking your details. You'll be able to place orders as soon as it's approved."
                  : "Share your mobile number, address and location once — approval usually takes a few minutes."}
              </p>
              <Button asChild size="sm" className="mt-3 rounded-xl">
                <Link to="/verify-account">
                  {verification.verification_status === "submitted"
                    ? "Review my details"
                    : "Start verification"}
                </Link>
              </Button>
            </div>
          </div>
        </section>
      )}

      <section className="px-4 pt-4">
        <FulfilmentMap />
      </section>

      <section className="p-4">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <MapPin className="h-4 w-4 text-primary" /> Delivery address
          </h2>
          <Link to="/addresses" className="text-xs font-semibold text-primary">
            Manage
          </Link>
        </div>

        {addresses && addresses.length > 0 ? (
          <div className="space-y-2.5">
            {addresses.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => setAddressId(a.id)}
                className={cn(
                  "w-full rounded-2xl border p-3 text-left text-sm transition-colors",
                  addressId === a.id ? "border-primary bg-primary-soft" : "border-border bg-card",
                )}
              >
                <div className="flex items-center gap-2">
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-semibold uppercase">
                    {a.label}
                  </span>
                  <span className="font-semibold">{a.recipient_name}</span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {[a.line1, a.line2, a.city, a.state, a.pincode].filter(Boolean).join(", ")}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">{a.phone}</p>
              </button>
            ))}
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-border p-5 text-center text-sm text-muted-foreground">
            No saved address yet.
            <div className="mt-3">
              <Button asChild size="sm" className="rounded-xl">
                <Link to="/addresses">Add address</Link>
              </Button>
            </div>
          </div>
        )}
      </section>

      <section className="px-4">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <Clock className="h-4 w-4 text-primary" /> Delivery slot
        </h2>
        <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
          {slots.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={slotId === s.id}
              onClick={() => setSlotId(s.id)}
              className={cn(
                "w-40 shrink-0 rounded-2xl border p-3 text-left transition-colors",
                slotId === s.id ? "border-primary bg-primary-soft" : "border-border bg-card",
              )}
            >
              <p className="text-xs font-semibold">{s.day}</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">{s.window}</p>
              {s.soon && (
                <span className="mt-1.5 inline-block rounded-full bg-accent px-2 py-0.5 text-[10px] font-bold text-accent-foreground">
                  Fastest
                </span>
              )}
            </button>
          ))}
        </div>
      </section>

      <section className="p-4">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <CreditCard className="h-4 w-4 text-primary" /> Payment method
        </h2>
        <div className="space-y-2">
          {availablePaymentMethods.map((m) => (
            <button
              key={m.id}
              type="button"
              disabled={!m.available}
              aria-pressed={payment === m.id}
              onClick={() => setPayment(m.id)}
              className={cn(
                "flex w-full items-center gap-3 rounded-2xl border p-3 text-left transition-colors disabled:opacity-50",
                payment === m.id ? "border-primary bg-primary-soft" : "border-border bg-card",
              )}
            >
              <span
                className={cn(
                  "grid h-4 w-4 shrink-0 place-items-center rounded-full border",
                  payment === m.id ? "border-primary" : "border-muted-foreground",
                )}
              >
                {payment === m.id && <span className="h-2 w-2 rounded-full bg-primary" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">{m.label}</span>
                <span className="block text-xs text-muted-foreground">{m.hint}</span>
              </span>
              {!m.available && (
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-semibold">
                  Coming soon
                </span>
              )}
            </button>
          ))}
        </div>
      </section>

      <section className="px-4">
        <h2 className="mb-2 text-sm font-semibold">Order summary</h2>
        <div className="rounded-2xl border border-border bg-card p-4 text-sm card-elevated">
          {items.map((l) => (
            <div key={l.id} className="flex justify-between py-1">
              <span className="min-w-0 truncate text-muted-foreground">
                {l.product.name} × {l.quantity}
              </span>
              <span className="ml-3 font-medium">
                {formatINR(lineUnitPrice(l) * l.quantity)}
              </span>
            </div>
          ))}
          {totals.discount > 0 && (
            <div className="mt-2 flex justify-between border-t border-border pt-2 text-primary">
              <span>Coupon {validCoupon?.code}</span>
              <span className="font-medium">−{formatINR(totals.discount)}</span>
            </div>
          )}
          <div className="mt-2 flex justify-between border-t border-border pt-2">
            <span className="text-muted-foreground">Delivery</span>
            <span className="font-medium">
              {totals.deliveryFee === 0 ? "FREE" : formatINR(totals.deliveryFee)}
            </span>
          </div>
          <div className="flex justify-between py-1">
            <span className="text-muted-foreground">Taxes &amp; charges</span>
            <span className="font-medium">{formatINR(totals.tax)}</span>
          </div>
          <div className="mt-2 flex justify-between border-t border-border pt-2 text-base font-bold">
            <span>Total</span>
            <span className="text-primary">{formatINR(totals.total)}</span>
          </div>
        </div>
      </section>

      <section className="p-4">
        <h2 className="mb-2 text-sm font-semibold">Delivery notes (optional)</h2>
        <Textarea
          value={notes}
          maxLength={500}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Landmark, preferred time, etc."
          className="rounded-xl"
        />
      </section>

      <div className="flex items-center gap-2 px-4 pb-2 text-xs text-muted-foreground">
        <Truck className="h-4 w-4 text-accent" />
        {payment === "cod"
          ? "Pay cash when your order arrives."
          : "You will be redirected to the secure Razorpay payment window."}
      </div>

      <div className="p-4">
        <Button
          className="h-12 w-full rounded-xl text-base"
          disabled={!addressId || items.length === 0 || orderMutation.isPending || !verified}
          onClick={() => orderMutation.mutate()}
        >
          {orderMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {verified ? `Place order · ${formatINR(totals.total)}` : "Awaiting account verification"}
        </Button>
      </div>
    </PageShell>
  );
}
