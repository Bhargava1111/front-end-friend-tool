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
 * Place categories worth recognizing around a pin. A bare Nearby Search only
 * returns prominent landmarks (it misses PGs and small shops entirely), so we
 * ask for the everyday categories a delivery address can be.
 */
const NEARBY_TYPES = [
  "lodging",
  "restaurant",
  "cafe",
  "bakery",
  "meal_takeaway",
  "supermarket",
  "grocery_store",
  "convenience_store",
  "department_store",
  "shopping_mall",
  "clothing_store",
  "electronics_store",
  "furniture_store",
  "hardware_store",
  "jewelry_store",
  "pharmacy",
  "hospital",
  "doctor",
  "dentist",
  "school",
  "university",
  "bank",
  "atm",
  "post_office",
  "police",
  "local_government_office",
  "library",
  "courthouse",
  "hindu_temple",
  "church",
  "mosque",
  "park",
  "movie_theater",
  "museum",
  "gym",
  "beauty_salon",
  "hair_salon",
  "laundry",
  "gas_station",
  "parking",
  "bus_station",
  "train_station",
  "transit_station",
  "taxi_stand",
  "electric_vehicle_charging_station",
];

type NearbyPlace = PlaceSuggestion & { km: number };

/** Named places around a point, closest first (empty when unavailable). */
async function nearbyGooglePlaces(coords: LatLng, radiusM: number): Promise<NearbyPlace[]> {
  if (typeof window === "undefined") return [];
  const key = env.googleMapsApiKey;
  if (!key) return [];

  try {
    const res = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask":
          "places.displayName,places.formattedAddress,places.location,places.addressComponents",
      },
      body: JSON.stringify({
        includedTypes: NEARBY_TYPES,
        locationRestriction: {
          circle: { center: { latitude: coords.lat, longitude: coords.lng }, radius: radiusM },
        },
        maxResultCount: 20,
        languageCode: "en",
        regionCode: "IN",
      }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      places?: Array<{
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: { latitude: number; longitude: number };
        addressComponents?: Array<{ longText?: string; types?: string[] }>;
      }>;
    };

    const found: NearbyPlace[] = [];
    for (const p of data.places ?? []) {
      const name = (p.displayName?.text ?? "").trim();
      const loc = p.location;
      if (!name || !loc) continue;
      const comps = p.addressComponents ?? [];
      const comp = (t: string) => comps.find((c) => c.types?.includes(t))?.longText ?? "";
      found.push({
        label: name,
        detail: p.formattedAddress || "",
        lat: loc.latitude,
        lng: loc.longitude,
        pincode: comp("postal_code") || null,
        city: comp("locality") || comp("administrative_area_level_2") || null,
        state: comp("administrative_area_level_1") || null,
        km: distanceKm(coords, { lat: loc.latitude, lng: loc.longitude }),
      });
    }
    return found.sort((a, b) => a.km - b.km);
  } catch {
    return [];
  }
}

export async function locationFromCoords(
  coords: LatLng,
  stores: Array<{ latitude: number; longitude: number; name: string }>,
  accuracyM?: number,
) {
  const [place, nearby] = await Promise.all([
    reverseGeocodeLabel(coords.lat, coords.lng),
    nearbyGooglePlaces(coords, 300),
  ]);
  // If the pin sits on a building, the place in it IS the address: reverse
  // geocoding alone can only see the street ("Devasandra Main Road") and
  // would lose "Sri Vengamamba PG for gents".
  const onSite = nearby.find((p) => p.km <= 0.05) ?? null;
  const landmarkPlace = nearby.find((p) => p.label !== onSite?.label) ?? null;
  const landmark = landmarkPlace?.label || place.landmark || undefined;
  const baseDetail = onSite?.detail || place.detail;
  const detailWithLandmark =
    landmark && !baseDetail.includes(landmark)
      ? `${baseDetail} · Near ${landmark}`
      : baseDetail;
  const closest = nearestStore(coords, stores);
  const accuracy = accuracyM ? ` · ±${Math.round(accuracyM)} m` : "";
  const storeNote =
    closest && closest.km <= 50
      ? `${formatKm(closest.km)} from ${closest.store.name.split("—").pop()?.trim() ?? closest.store.name}`
      : null;
  return {
    label: onSite?.label || place.label,
    detail: storeNote
      ? `${detailWithLandmark}${accuracy} · ${storeNote}`
      : `${detailWithLandmark}${accuracy}`,
    street: place.street ?? undefined,
    landmark,
    lat: coords.lat,
    lng: coords.lng,
    pincode: onSite?.pincode || place.pincode || undefined,
    city: onSite?.city || place.city || undefined,
    state: onSite?.state || place.state || undefined,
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
 * Google Places API (New) Text Search over REST, using the same browser key as
 * the map. Best for exact POI names (PGs, shops, temples). Returns null when
 * the key/API is unavailable so callers can fall back to the backend.
 */
async function googlePlacePredictions(q: string, bias?: LatLng | null): Promise<PlaceSuggestion[] | null> {
  if (typeof window === "undefined") return null;
  const key = env.googleMapsApiKey;
  if (!key) return null;

  const body: Record<string, unknown> = {
    textQuery: q,
    languageCode: "en",
    regionCode: "IN",
    maxResultCount: 8,
  };
  if (bias) {
    body.locationBias = {
      circle: { center: { latitude: bias.lat, longitude: bias.lng }, radius: 8000 },
    };
  }

  try {
    const init: RequestInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask":
          "places.displayName,places.formattedAddress,places.location,places.addressComponents",
      },
      body: JSON.stringify(body),
    };
    // One retry: transient network/limit failures should not empty the dropdown.
    let res = await fetch("https://places.googleapis.com/v1/places:searchText", init);
    if (!res.ok) {
      await new Promise((r) => setTimeout(r, 500));
      res = await fetch("https://places.googleapis.com/v1/places:searchText", init);
    }
    if (!res.ok) return null;
    const data = (await res.json()) as {
      places?: Array<{
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: { latitude: number; longitude: number };
        addressComponents?: Array<{ longText?: string; types?: string[] }>;
      }>;
    };
    const places = data.places ?? [];
    if (!places.length) return null;

    const suggestions = places.map((p) => {
      const comps = p.addressComponents ?? [];
      const comp = (t: string) => comps.find((c) => c.types?.includes(t))?.longText ?? "";
      return {
        label: p.displayName?.text || q,
        detail: p.formattedAddress || "",
        lat: p.location?.latitude ?? 0,
        lng: p.location?.longitude ?? 0,
        pincode: comp("postal_code") || null,
        city: comp("locality") || comp("administrative_area_level_2") || null,
        state: comp("administrative_area_level_1") || null,
      };
    });

    if (bias) {
      suggestions.sort(
        (a, b) => distanceKm(bias, { lat: a.lat, lng: a.lng }) - distanceKm(bias, { lat: b.lat, lng: b.lng }),
      );
    }
    return suggestions;
  } catch {
    return null;
  }
}

/**
 * Exact details (name, address, coordinates) for a place the user tapped on
 * the map. Reverse geocoding coordinates can only see the street, so this is
 * how "Sri Vengamamba PG for gents" survives instead of becoming
 * "Devasandra Main Road".
 */
export async function googlePlaceDetails(placeId: string): Promise<PlaceSuggestion | null> {
  if (typeof window === "undefined") return null;
  const key = env.googleMapsApiKey;
  if (!key || !placeId) return null;

  try {
    const res = await fetch(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      {
        headers: {
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask":
            "displayName,formattedAddress,location,addressComponents",
        },
      },
    );
    if (!res.ok) return null;
    const p = (await res.json()) as {
      displayName?: { text?: string };
      formattedAddress?: string;
      location?: { latitude: number; longitude: number };
      addressComponents?: Array<{ longText?: string; types?: string[] }>;
    };
    if (!p.location) return null;
    const comps = p.addressComponents ?? [];
    const comp = (t: string) => comps.find((c) => c.types?.includes(t))?.longText ?? "";
    return {
      label: p.displayName?.text || p.formattedAddress || "Selected place",
      detail: p.formattedAddress || "",
      lat: p.location.latitude,
      lng: p.location.longitude,
      pincode: comp("postal_code") || null,
      city: comp("locality") || comp("administrative_area_level_2") || null,
      state: comp("administrative_area_level_1") || null,
    };
  } catch {
    return null;
  }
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
  const url = `${getApiBase()}/geocode/search/?${params.toString()}`;
  try {
    let res = await fetch(url);
    if (!res.ok) {
      await new Promise((r) => setTimeout(r, 500));
      res = await fetch(url);
    }
    if (!res.ok) return [];
    const data = (await res.json()) as PlaceSuggestion[] | { results?: PlaceSuggestion[] };
    return Array.isArray(data) ? data : (data.results ?? []);
  } catch {
    return [];
  }
}
