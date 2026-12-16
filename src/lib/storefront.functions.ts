import { apiFetch } from "@/lib/api";
import { DEFAULT_SETTINGS, type StoreSettings } from "./commerce";
import type { Banner, Product } from "./types";

export type BrandDirectoryItem = {
  id: string;
  name: string;
  slug: string;
  tagline: string | null;
  logo_url: string | null;
  banner_url: string | null;
  sort_order?: number;
  products: Product[];
};

export type BrandDirectoryResponse = {
  banners?: Banner[];
  brands: BrandDirectoryItem[];
};

export function findBrandBySlug(brands: BrandDirectoryItem[], slug: string) {
  const normalized = slug.trim().toLowerCase();
  return (
    brands.find((brand) => brand.slug === slug) ??
    brands.find((brand) => brand.slug.toLowerCase() === normalized) ??
    null
  );
}

export async function getStorefrontMeta() {
  const [brands, coupons, appConfig] = await Promise.all([
    apiFetch<{ brands?: unknown[] }>("/catalog/brands/directory/").then((d) => d.brands ?? []),
    apiFetch<unknown[]>("/coupons/"),
    apiFetch<{
      site_profile?: Partial<StoreSettings["site_profile"]>;
      payment_gateway?: StoreSettings["payment_gateway"];
    }>("/app/config/").catch(() => null),
  ]);

  const settings = { ...DEFAULT_SETTINGS } as StoreSettings;
  if (appConfig?.site_profile) {
    settings.site_profile = { ...DEFAULT_SETTINGS.site_profile, ...appConfig.site_profile };
  }
  if (appConfig?.payment_gateway) {
    settings.payment_gateway = appConfig.payment_gateway;
  }

  return {
    settings,
    brands,
    coupons,
  };
}

export async function getPlacementBanners({
  data,
}: {
  data: { placement: "home" | "offers" | "festive" | "coupons" | "brands" | "combos" };
}) {
  return apiFetch(`/banners/?placement=${data.placement}`);
}

export async function getProductReviews({ data }: { data: { productId: string } }) {
  const list = await apiFetch<Array<{ rating: number }>>(`/products/${data.productId}/reviews/`);
  const average = list.length
    ? Math.round((list.reduce((s, r) => s + r.rating, 0) / list.length) * 10) / 10
    : 0;
  const distribution = [5, 4, 3, 2, 1].map((star) => ({
    star,
    count: list.filter((r) => r.rating === star).length,
  }));
  return { reviews: list, average, total: list.length, distribution };
}

export async function getBrandDirectory() {
  return apiFetch<BrandDirectoryResponse>("/catalog/brands/directory/");
}
