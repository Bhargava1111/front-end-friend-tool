export type LatLng = { lat: number; lng: number };

export type StoreLocation = {
  id: string;
  name: string;
  address_text: string;
  city: string;
  state: string;
  pincode: string;
  latitude: number;
  longitude: number;
  phone: string | null;
  opening_hours: string;
  delivery_radius_km: number;
  is_active: boolean;
};

/** Great-circle distance in kilometres. */
export function distanceKm(a: LatLng, b: LatLng) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function formatKm(km: number) {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}

export function nearestStore<T extends { latitude: number; longitude: number }>(
  point: LatLng,
  stores: T[],
) {
  if (stores.length === 0) return null;
  return stores
    .map((store) => ({
      store,
      km: distanceKm(point, { lat: store.latitude, lng: store.longitude }),
    }))
    .sort((a, b) => a.km - b.km)[0];
}

/** Rough ETA used for the delivery promise strip. */
export function etaMinutes(km: number) {
  return Math.max(12, Math.round(10 + km * 4));
}

/** Project a set of coordinates into 0-100 % positions for the fallback map. */
export function projectPoints(points: LatLng[], padding = 12) {
  if (points.length === 0) return [] as Array<{ x: number; y: number }>;
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const spanLat = Math.max(maxLat - minLat, 0.01);
  const spanLng = Math.max(maxLng - minLng, 0.01);
  const usable = 100 - padding * 2;
  return points.map((p) => ({
    x: padding + ((p.lng - minLng) / spanLng) * usable,
    y: padding + ((maxLat - p.lat) / spanLat) * usable,
  }));
}

/** Inverse of projectPoints — convert a tap on the schematic map to lat/lng. */
export function unprojectPoint(
  xPct: number,
  yPct: number,
  points: LatLng[],
  padding = 12,
): LatLng | null {
  if (points.length === 0) return null;
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const spanLat = Math.max(maxLat - minLat, 0.01);
  const spanLng = Math.max(maxLng - minLng, 0.01);
  const usable = 100 - padding * 2;
  const lng = minLng + ((xPct - padding) / usable) * spanLng;
  const lat = maxLat - ((yPct - padding) / usable) * spanLat;
  return { lat, lng };
}

export function mapBounds(points: LatLng[]) {
  if (points.length === 0) return null;
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  return {
    minLat: Math.min(...lats),
    maxLat: Math.max(...lats),
    minLng: Math.min(...lngs),
    maxLng: Math.max(...lngs),
  };
}

import { getApiBase } from "@/lib/api";
import { env } from "@/lib/env";
import { getDeviceCoords } from "@/lib/device-location";

export const DEFAULT_CENTER: LatLng = { lat: 13.0418, lng: 80.2341 };

type ReverseGeocodeResponse = {
  label: string;
  detail: string;
  street?: string | null;
  suburb?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  line1?: string;
  line2?: string | null;
  landmark?: string | null;
  latitude?: number;
  longitude?: number;
};

export type ParsedAddress = {
  line1: string;
  line2: string;
  city: string;
  state: string;
  pincode: string;
  landmark?: string;
  latitude: number;
  longitude: number;
  fullAddress?: string;
};

async function reverseGeocodeBigDataCloud(lat: number, lng: number): Promise<ReverseGeocodeResponse> {
  const res = await fetch(
    `${env.geoReverseUrl}?latitude=${lat}&longitude=${lng}&localityLanguage=en`,
  );
  if (!res.ok) throw new Error("reverse geocode failed");
  const data = await res.json();
  const admin = data.localityInfo?.administrative ?? [];
  const suburb = [...admin].reverse().find((a: { order: number }) => a.order >= 8)?.name;
  const city = data.city || data.locality;
  const label =
    suburb && city && suburb !== city
      ? `${suburb}, ${city}`
      : city || data.principalSubdivision || "Current location";
  const detail = [suburb, city, data.principalSubdivision, data.postcode]
    .filter((part: string, i: number, arr: string[]) => part && arr.indexOf(part) === i)
    .join(" · ");
  return {
    label,
    detail: detail || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
    suburb,
    city,
    state: data.principalSubdivision || undefined,
    pincode: data.postcode || undefined,
  };
}

function formatFullAddress(place: ReverseGeocodeResponse, lat: number, lng: number) {
  const parts = [
    place.line1,
    place.street && place.street !== place.line1 ? place.street : "",
    place.line2,
    place.suburb,
    place.city,
    place.state,
    place.pincode,
  ].filter((part, index, arr) => {
    const value = (part || "").trim();
    if (!value) return false;
    return arr.findIndex((other) => (other || "").trim().toLowerCase() === value.toLowerCase()) === index;
  });
  if (place.label && place.label.split(",").length >= 3) {
    return place.label;
  }
  return parts.join(", ") || place.label || `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

/** Resolve GPS coordinates to saved-address form fields. */
export async function addressFromCoords(lat: number, lng: number): Promise<ParsedAddress> {
  try {
    const res = await fetch(
      `${getApiBase()}/geocode/reverse/?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    );
    if (res.ok) {
      const data = (await res.json()) as ReverseGeocodeResponse;
      return {
        line1: data.line1 || data.street || data.suburb || data.label.split(",")[0] || "",
        line2: data.line2 || "",
        city: data.city || "",
        state: data.state || "",
        pincode: data.pincode || "",
        landmark: data.landmark || undefined,
        latitude: data.latitude ?? lat,
        longitude: data.longitude ?? lng,
        fullAddress: formatFullAddress(data, lat, lng),
      };
    }
  } catch {
    // fall through
  }

  const place = await reverseGeocodeLabel(lat, lng);
  return {
    line1: place.street || place.label.split(",")[0] || "",
    line2: "",
    city: place.city || "",
    state: place.state || "",
    pincode: place.pincode || "",
    latitude: lat,
    longitude: lng,
    fullAddress: [place.street, place.label, place.detail].filter(Boolean).join(", "),
  };
}

/** Read device GPS and return address form fields. */
export async function detectCurrentAddress() {
  const coords = await getDeviceCoords();
  return addressFromCoords(coords.latitude, coords.longitude);
}

/** Resolve GPS coordinates to a human-readable street + area name. */
export async function reverseGeocodeLabel(
  lat: number,
  lng: number,
): Promise<{
  label: string;
  detail: string;
  pincode?: string | null;
  street?: string | null;
  suburb?: string | null;
  city?: string | null;
  state?: string | null;
  landmark?: string | null;
}> {
  try {
    const res = await fetch(
      `${getApiBase()}/geocode/reverse/?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    );
    if (res.ok) {
      const data = (await res.json()) as ReverseGeocodeResponse;
      return {
        label: data.label,
        detail: data.detail || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
        pincode: data.pincode || undefined,
        street: data.street || undefined,
        suburb: data.suburb || undefined,
        city: data.city || undefined,
        state: data.state || undefined,
        landmark: data.landmark || undefined,
      };
    }
  } catch {
    // fall through to backup provider
  }

  try {
    return await reverseGeocodeBigDataCloud(lat, lng);
  } catch {
    return {
      label: "Current location",
      detail: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
    };
  }
}

/**
 * Nearest named place within ~300 m via Google Places nearby search.
 * Returns null when the Places library is unavailable or nothing is that close.
 */
export async function nearestGoogleLandmark(coords: LatLng): Promise<string | null> {
  await waitForPlacesLib();
  return new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = (typeof window !== "undefined" ? (window as any).google : undefined) as any;
    if (!g?.maps?.places?.PlacesService) {
      resolve(null);
      return;
    }
    try {
      const svc = new g.maps.places.PlacesService(document.createElement("div"));
      svc.nearbySearch(
        { location: new g.maps.LatLng(coords.lat, coords.lng), radius: 250 },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (results: any[] | null, status: string) => {
          if (status !== "OK" || !results?.length) {
            resolve(null);
            return;
          }
          let bestName: string | null = null;
          let bestKm = 0.3;
          for (const r of results) {
            const name = String(r?.name ?? "").trim();
            const loc = r?.geometry?.location;
            if (!name || !loc) continue;
            const km = distanceKm(coords, { lat: loc.lat(), lng: loc.lng() });
            if (km <= bestKm) {
              bestKm = km;
              bestName = name;
            }
          }
          resolve(bestName);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

export async function locationFromCoords(
  coords: LatLng,
  stores: Array<{ latitude: number; longitude: number; name: string }>,
  accuracyM?: number,
) {
  const place = await reverseGeocodeLabel(coords.lat, coords.lng);
  const googleLandmark = await nearestGoogleLandmark(coords);
  const landmark = googleLandmark || place.landmark || undefined;
  const detailWithLandmark =
    landmark && !place.detail.includes(landmark)
      ? `${place.detail} · Near ${landmark}`
      : place.detail;
  const closest = nearestStore(coords, stores);
  const accuracy = accuracyM ? ` · ±${Math.round(accuracyM)} m` : "";
  const storeNote =
    closest && closest.km <= 50
      ? `${formatKm(closest.km)} from ${closest.store.name.split("—").pop()?.trim() ?? closest.store.name}`
      : null;
  return {
    label: place.label,
    detail: storeNote
      ? `${detailWithLandmark}${accuracy} · ${storeNote}`
      : `${detailWithLandmark}${accuracy}`,
    street: place.street ?? undefined,
    landmark,
    lat: coords.lat,
    lng: coords.lng,
    pincode: place.pincode ?? undefined,
    source: "gps" as const,
  };
}

type ForwardGeocodeResponse = {
  latitude: number;
  longitude: number;
  source: string;
  label: string;
};

/** Place a map pin from a 6-digit pincode (store match or geocode API). */
export async function coordsFromPincode(
  pincode: string,
  stores: Array<{ pincode: string; latitude: number; longitude: number }> = [],
): Promise<LatLng | null> {
  const digits = pincode.replace(/\D/g, "");
  if (digits.length !== 6) return null;

  const store = stores.find((s) => s.pincode === digits);
  if (store) return { lat: store.latitude, lng: store.longitude };

  try {
    const res = await fetch(
      `${getApiBase()}/geocode/forward/?pincode=${encodeURIComponent(digits)}`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as ForwardGeocodeResponse;
    return { lat: data.latitude, lng: data.longitude };
  } catch {
    return null;
  }
}

export type PlaceSuggestion = {
  label: string;
  detail: string;
  lat: number;
  lng: number;
  pincode?: string | null;
  city?: string | null;
  state?: string | null;
};

/**
 * The Maps JS loads async (libraries=places), so early searches can race it.
 * Poll briefly for google.maps.places to become available.
 */
async function waitForPlacesLib(timeoutMs = 3000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = (typeof window !== "undefined" ? (window as any).google : undefined) as any;
    if (g?.maps?.places) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/**
 * Google Places Autocomplete (client-side, same browser key as the map).
 * Best for exact POI names (PGs, shops, temples). Returns null when the
 * Places library/API is unavailable so callers can fall back to the backend.
 */
async function googlePlacePredictions(q: string, bias?: LatLng | null): Promise<PlaceSuggestion[] | null> {
  await waitForPlacesLib();
  return new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = (typeof window !== "undefined" ? (window as any).google : undefined) as any;
    const AutocompleteService = g?.maps?.places?.AutocompleteService;
    if (!AutocompleteService) {
      resolve(null);
      return;
    }
    try {
      const sessionToken = new g.maps.places.AutocompleteSessionToken();
      const request: Record<string, unknown> = {
        input: q,
        componentRestrictions: { country: "in" },
        sessionToken,
      };
      if (bias) {
        request.location = new g.maps.LatLng(bias.lat, bias.lng);
        request.radius = 8000;
      }
      const service = new AutocompleteService();
      service.getPlacePredictions(request, (preds: Array<{ place_id: string; description?: string; structured_formatting?: { main_text?: string; secondary_text?: string } }>, status: string) => {
        if (status !== "OK" || !preds?.length) {
          resolve(null);
          return;
        }
        const placesService = new g.maps.places.PlacesService(document.createElement("div"));
        const top = preds.slice(0, 6);
        const out: Array<PlaceSuggestion | null> = top.map(() => null);
        let done = 0;
        top.forEach((pred, i) => {
          placesService.getDetails(
            {
              placeId: pred.place_id,
              fields: ["name", "formatted_address", "geometry", "address_components"],
              sessionToken,
            },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (place: any, detStatus: string) => {
              done += 1;
              const loc = place?.geometry?.location;
              if (detStatus === "OK" && place && loc) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const comps: any[] = place.address_components ?? [];
                const comp = (t: string) =>
                  comps.find((c) => c.types?.includes(t))?.longText ?? "";
                out[i] = {
                  label: place.name || pred.structured_formatting?.main_text || q,
                  detail: place.formatted_address || pred.description || "",
                  lat: loc.lat(),
                  lng: loc.lng(),
                  pincode: comp("postal_code") || null,
                  city: comp("locality") || comp("administrative_area_level_2") || null,
                  state: comp("administrative_area_level_1") || null,
                };
              }
              if (done >= top.length) {
                const filled = out.filter((x): x is PlaceSuggestion => x !== null);
                resolve(filled.length ? filled : null);
              }
            },
          );
        });
      });
    } catch {
      resolve(null);
    }
  });
}

/** Place search for the location picker (Google Places first, backend fallback). */
export async function searchPlaces(q: string, bias?: LatLng | null): Promise<PlaceSuggestion[]> {
  const fromGoogle = await googlePlacePredictions(q, bias);
  if (fromGoogle && fromGoogle.length) return fromGoogle;

  const params = new URLSearchParams({ q });
  if (bias) {
    params.set("lat", String(bias.lat));
    params.set("lng", String(bias.lng));
  }
  const res = await fetch(`${getApiBase()}/geocode/search/?${params.toString()}`);
  if (!res.ok) return [];
  const data = (await res.json()) as PlaceSuggestion[] | { results?: PlaceSuggestion[] };
  return Array.isArray(data) ? data : (data.results ?? []);
}
