import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown, LocateFixed, MapPin, Search, Store as StoreIcon } from "lucide-react";
import { toast } from "sonner";
import { getStoreLocations } from "@/lib/location.functions";
import { useDeliveryLocation } from "@/lib/client-store";
import { useHydrated } from "@/hooks/use-hydrated";
import {
  distanceKm,
  etaMinutes,
  formatKm,
  googlePlaceDetails,
  locationFromCoords,
  nearestStore,
  searchPlaces,
  type LatLng,
  type PlaceSuggestion,
  type StoreLocation,
} from "@/lib/geo";
import { StoreMap } from "@/components/store-map";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { getDeviceCoords } from "@/lib/device-location";

export function useStores() {
  return useQuery({
    queryKey: ["stores"],
    queryFn: () => getStoreLocations() as Promise<StoreLocation[]>,
    staleTime: 5 * 60 * 1000,
  });
}

function storeLabel(name: string) {
  return name.split("—").pop()?.trim() ?? name;
}

/** Loose name match so "Sri Vengamambha PG for Gents" still matches Google's spelling. */
function nameMatches(query: string, label: string) {
  const norm = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  const q = norm(query);
  const l = norm(label);
  if (!q || !l) return false;
  if (l.includes(q) || q.includes(l)) return true;
  const qTokens = new Set(q.split(" ").filter((t) => t.length > 2));
  const lTokens = new Set(l.split(" ").filter((t) => t.length > 2));
  let shared = 0;
  for (const t of qTokens) if (lTokens.has(t)) shared++;
  return shared >= Math.min(2, qTokens.size);
}

/**
 * Detects the customer's real GPS location on first visit.
 * Does not fall back to a hard-coded store — the user picks a store if GPS is unavailable.
 */
function useAutoLocation(stores: StoreLocation[]) {
  const { location, setLocation } = useDeliveryLocation();
  const hydrated = useHydrated();
  const attempted = useRef(false);
  const [detectFailed, setDetectFailed] = useState(false);

  useEffect(() => {
    if (!hydrated || location || attempted.current) return;
    attempted.current = true;

    void (async () => {
      try {
        const coords = await getDeviceCoords();
        const next = await locationFromCoords(
          { lat: coords.latitude, lng: coords.longitude },
          stores,
          coords.accuracy,
        );
        setLocation({ ...next, picked: true });
        setDetectFailed(false);
      } catch {
        setDetectFailed(true);
      }
    })();
  }, [hydrated, location, stores, setLocation]);

  return detectFailed;
}

export function LocationBar({ className }: { className?: string }) {
  const hydrated = useHydrated();
  const { location } = useDeliveryLocation();
  const { data: stores = [] } = useStores();
  const [open, setOpen] = useState(false);
  const detectFailed = useAutoLocation(stores);

  const label = !hydrated
    ? "Detecting location…"
    : location
      ? location.label
      : detectFailed
        ? "Set delivery location"
        : "Detecting location…";

  const sublabel = (() => {
    if (location?.source !== "gps" || !location.detail) return null;
    const parts = location.detail
      .split(" · ±")[0]
      .split(" · ")
      .map((p) => p.trim())
      .filter((p) => p && !/^\d+(\.\d+)?\s*(km|m) from /.test(p));
    // Show the most informative tail (area · city · state · pincode), not just the street.
    return parts.length > 1 ? parts.slice(-3).join(" · ") : null;
  })();

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button type="button" className={cn("min-w-0 text-left", className)}>
          <span className="flex items-center gap-1 text-xs text-primary-foreground/70">
            <MapPin className="h-3.5 w-3.5 shrink-0" /> Deliver to
          </span>
          <span className="mt-0.5 flex min-w-0 items-start gap-1">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold">{label}</span>
              {sublabel && sublabel !== label && (
                <span className="block truncate text-[11px] font-normal text-primary-foreground/75">
                  {sublabel}
                </span>
              )}
            </span>
            <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-80" />
          </span>
        </button>
      </SheetTrigger>
      <SheetContent side="bottom" className="max-h-[92vh] overflow-y-auto rounded-t-3xl">
        <SheetHeader className="text-left">
          <SheetTitle>Delivery location</SheetTitle>
        </SheetHeader>
        <LocationPicker onDone={() => setOpen(false)} />
      </SheetContent>
    </Sheet>
  );
}

export function LocationPicker({ onDone }: { onDone?: () => void }) {
  const { data: stores = [] } = useStores();
  const { location, setLocation } = useDeliveryLocation();
  const [pincode, setPincode] = useState("");
  const [locating, setLocating] = useState(false);

  const point =
    location?.lat != null && location?.lng != null ? { lat: location.lat, lng: location.lng } : null;
  const near = useMemo(() => (point ? nearestStore(point, stores) : null), [point, stores]);

  // Rapido-style draft pin: moving the pin only stages a spot until the user confirms.
  const [draft, setDraft] = useState<LatLng | null>(point);
  const [resolved, setResolved] = useState<Awaited<ReturnType<typeof locationFromCoords>> | null>(
    null,
  );
  const [resolving, setResolving] = useState(false);
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<PlaceSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchRan, setSearchRan] = useState(false);
  const resolveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resolveSeq = useRef(0);
  const searchSeq = useRef(0);
  const lastSelectedLabel = useRef<string>("");
  // When the user picks a search result, keep that place's own name/address -
  // reverse geocoding the pin would replace "Sri Vengamamba PG for gents"
  // with the surrounding street.
  const pinnedPlace = useRef<PlaceSuggestion | null>(null);
  const queryRef = useRef("");
  const locLat = location?.lat ?? null;
  const locLng = location?.lng ?? null;

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  useEffect(() => {
    if (locLat == null || locLng == null) return;
    pinnedPlace.current = null;
    setDraft({ lat: locLat, lng: locLng });
    if (location) {
      setResolved({
        label: location.label,
        detail: location.detail,
        street: location.street,
        landmark: location.landmark,
        lat: locLat,
        lng: locLng,
        pincode: location.pincode,
        city: location.city,
        state: location.state,
        source: "gps",
      });
    }
    // Refresh from the geocoder so landmark/city improvements apply to
    // locations saved before they existed (backend grid cache keeps this fast).
    const coords = { lat: locLat, lng: locLng };
    void resolveDraft(coords).then((next) => {
      if (!next) return;
      const saved = useDeliveryLocation.getState().location;
      // Never touch a spot the user picked: only legacy saves (no `picked`)
      // may carry stale metadata from older builds.
      if (!saved || saved.picked) return;
      if (saved.lat !== coords.lat || saved.lng !== coords.lng) return;
      const pincodeChanged = Boolean(saved.pincode && next.pincode && saved.pincode !== next.pincode);
      const staleStoreNote = /\d[\d.,]*\s*(km|m) from /.test(saved.detail);
      if (pincodeChanged || staleStoreNote) {
        // Repair derived metadata only - coordinates stay exactly as saved.
        setLocation({
          ...saved,
          label: next.label,
          detail: next.detail,
          street: next.street ?? saved.street,
          landmark: next.landmark ?? saved.landmark,
          pincode: next.pincode ?? saved.pincode,
          city: next.city ?? saved.city,
          state: next.state ?? saved.state,
          picked: true,
        });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locLat, locLng]);

  function resolveDraft(
    coords: LatLng,
  ): Promise<Awaited<ReturnType<typeof locationFromCoords>> | null> {
    if (resolveTimer.current) clearTimeout(resolveTimer.current);
    const seq = ++resolveSeq.current;
    setResolving(true);
    return new Promise((resolve) => {
      resolveTimer.current = setTimeout(async () => {
        try {
          const geo = await locationFromCoords(coords, stores);
          if (seq !== resolveSeq.current) {
            resolve(null);
            return;
          }
          const pinned = pinnedPlace.current;
          let next: typeof geo;
          if (
            pinned != null &&
            Math.abs(pinned.lat - coords.lat) < 1e-6 &&
            Math.abs(pinned.lng - coords.lng) < 1e-6
          ) {
            next = {
              ...geo,
              label: pinned.label,
              detail:
                geo.landmark && !pinned.detail.includes(geo.landmark)
                  ? `${pinned.detail} · Near ${geo.landmark}`
                  : pinned.detail,
              street: pinned.detail.split("·")[0]?.trim() || geo.street,
              pincode: pinned.pincode ?? geo.pincode,
              city: pinned.city ?? geo.city,
              state: pinned.state ?? geo.state,
            };
          } else {
            next = geo;
            // The pin alone can't tell a PG from the street around it, but the
            // text the user typed can: if a matching place is within 150 m,
            // that is the building they mean.
            const q = queryRef.current.trim();
            if (q.length >= 3) {
              const results = await searchPlaces(q, coords);
              if (seq !== resolveSeq.current) {
                resolve(null);
                return;
              }
              const match = results
                .map((r) => ({ ...r, km: distanceKm(coords, { lat: r.lat, lng: r.lng }) }))
                .filter((r) => r.km <= 0.15 && nameMatches(q, r.label))
                .sort((a, b) => a.km - b.km)[0];
              if (match) {
                const landmarkNote =
                  geo.landmark &&
                  geo.landmark !== match.label &&
                  !(match.detail || "").includes(geo.landmark)
                    ? ` · Near ${geo.landmark}`
                    : "";
                next = {
                  ...geo,
                  label: match.label,
                  detail: `${match.detail || geo.detail}${landmarkNote}`,
                  pincode: match.pincode ?? geo.pincode,
                  city: match.city ?? geo.city,
                  state: match.state ?? geo.state,
                };
              }
            }
          }
          setResolved(next);
          resolve(next);
        } catch {
          if (seq === resolveSeq.current) setResolved(null);
          resolve(null);
        } finally {
          if (seq === resolveSeq.current) setResolving(false);
        }
      }, 400);
    });
  }

  async function handlePinChange(coords: LatLng, placeId?: string) {
    // A tap on a named place (POI): use the place itself, at its own exact
    // coordinates, instead of reverse geocoding the street around it.
    if (placeId) {
      const place = await googlePlaceDetails(placeId);
      if (place) {
        applyPinnedPlace(place);
        return;
      }
    }
    pinnedPlace.current = null;
    lastSelectedLabel.current = "";
    setDraft(coords);
    resolveDraft(coords);
  }

  function applyPinnedPlace(place: PlaceSuggestion) {
    const coords = { lat: place.lat, lng: place.lng };
    pinnedPlace.current = place;
    setDraft(coords);
    // Show the place exactly as picked, instantly; enrichment follows.
    setResolved({
      label: place.label,
      detail: place.detail,
      street: place.detail.split("·")[0]?.trim() || undefined,
      landmark: undefined,
      lat: coords.lat,
      lng: coords.lng,
      pincode: place.pincode ?? undefined,
      city: place.city ?? undefined,
      state: place.state ?? undefined,
      source: "gps",
    });
    lastSelectedLabel.current = place.label;
    setQuery(place.label);
    setSuggestions([]);
    resolveDraft(coords);
  }

  function confirmDraft() {
    if (!draft || !resolved) return;
    setLocation({
      label: resolved.label,
      detail: resolved.detail,
      street: resolved.street,
      landmark: resolved.landmark,
      lat: draft.lat,
      lng: draft.lng,
      pincode: resolved.pincode,
      city: resolved.city ?? undefined,
      state: resolved.state ?? undefined,
      picked: true,
      source: "gps",
    });
    toast.success("Delivery location saved");
    onDone?.();
  }

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed && trimmed === lastSelectedLabel.current) {
      setSuggestions([]);
      setSearching(false);
      setSearchRan(false);
      return;
    }
    if (trimmed.length < 3) {
      setSuggestions([]);
      setSearching(false);
      setSearchRan(false);
      return;
    }
    const seq = ++searchSeq.current;
    setSearching(true);
    setSearchRan(false);
    const timer = setTimeout(async () => {
      try {
        const results = await searchPlaces(trimmed, point);
        if (seq === searchSeq.current) setSuggestions(results);
      } catch {
        if (seq === searchSeq.current) setSuggestions([]);
      } finally {
        if (seq === searchSeq.current) {
          setSearching(false);
          setSearchRan(true);
        }
      }
    }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  async function detect() {
    setLocating(true);
    pinnedPlace.current = null;
    try {
      const coords = await getDeviceCoords();
      const next = await locationFromCoords(
        { lat: coords.latitude, lng: coords.longitude },
        stores,
        coords.accuracy,
      );
      setLocation({ ...next, picked: true });
      setDraft({ lat: next.lat, lng: next.lng });
      setResolved(next);
      toast.success(
        coords.accuracy && coords.accuracy > 150
          ? "Location saved, but accuracy is low — try again outdoors"
          : "Location updated",
      );
      onDone?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't get your location. Pick a store or enter your pincode.");
    } finally {
      setLocating(false);
    }
  }

  return (
    <div className="space-y-4 pb-6">
      {(() => {
        const shown = resolved ?? location;
        if (!shown) return null;
        const pending =
          Boolean(location && draft) &&
          location!.lat != null &&
          location!.lng != null &&
          (Math.abs(location!.lat - draft!.lat) > 1e-5 ||
            Math.abs(location!.lng - draft!.lng) > 1e-5);
        return (
          <div className="rounded-2xl border border-border bg-secondary/30 p-3 text-sm">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {pending ? "Selected spot" : "Current delivery spot"}
            </p>
            <p className="mt-0.5 font-semibold text-foreground">{shown.label}</p>
            {shown.street && !shown.label.startsWith(shown.street) && (
              <p className="mt-0.5 text-xs text-muted-foreground">{shown.street}</p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">{shown.detail}</p>
          </div>
        );
      })()}

      <div className="relative">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && suggestions[0]) {
                e.preventDefault();
                applyPinnedPlace(suggestions[0]);
              }
            }}
            placeholder="Search street, area or landmark"
            className="pl-9"
            aria-label="Search for a place"
          />
        </div>
        {suggestions.length > 0 && (
          <div className="absolute inset-x-0 top-full z-20 mt-1 max-h-56 overflow-y-auto rounded-2xl border border-border bg-card shadow-lg">
            {suggestions.map((s, i) => (
              <button
                key={`${s.lat}-${s.lng}-${i}`}
                type="button"
                className="flex w-full items-start gap-2 px-3 py-2.5 text-left hover:bg-secondary/60"
                onClick={() => applyPinnedPlace(s)}
              >
                <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-foreground">
                    {s.label}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">{s.detail}</span>
                </span>
              </button>
            ))}
          </div>
        )}
        {query.trim().length >= 3 && !searching && searchRan && suggestions.length === 0 && (
          <p className="mt-1.5 text-xs text-muted-foreground">
            No matches yet — try a nearby street or area, or tap the place on the map.
          </p>
        )}
      </div>

      <StoreMap
        stores={stores}
        center={draft ?? point}
        activeId={near?.store.id ?? null}
        onSelect={(s) => {
          const coords = { lat: s.latitude, lng: s.longitude };
          pinnedPlace.current = null;
          lastSelectedLabel.current = "";
          setDraft(coords);
          resolveDraft(coords);
        }}
        onCenterChange={handlePinChange}
        className="h-72"
      />

      <div className="rounded-2xl border border-border bg-card p-3">
        <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <MapPin className="h-3.5 w-3.5 text-primary" /> Delivery spot
        </p>
        {resolved ? (
          <>
            <p className="mt-1 text-sm font-semibold text-foreground">{resolved.label}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{resolved.detail}</p>
            {resolving && (
              <p className="mt-1 text-[11px] text-muted-foreground">Updating details…</p>
            )}
          </>
        ) : resolving ? (
          <p className="mt-1 text-sm text-muted-foreground">Detecting address…</p>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            Drag the pin or tap the map to pick your exact spot.
          </p>
        )}
        <Button onClick={confirmDraft} disabled={!draft || !resolved || resolving} className="mt-3 w-full">
          Confirm location
        </Button>
      </div>

      <Button onClick={detect} disabled={locating} className="w-full gap-2">
        <LocateFixed className="h-4 w-4" />
        {locating ? "Detecting…" : "Use my current location"}
      </Button>

      <div className="flex gap-2">
        <Input
          inputMode="numeric"
          maxLength={6}
          placeholder="Enter 6-digit pincode"
          value={pincode}
          onChange={(e) => setPincode(e.target.value.replace(/\D/g, ""))}
        />
        <Button
          variant="secondary"
          onClick={() => {
            if (pincode.length !== 6) return toast.error("Enter a valid 6-digit pincode");
            const match = stores.find((s) => s.pincode === pincode);
            setLocation({
              label: match ? storeLabel(match.name) : `Pincode ${pincode}`,
              detail: match ? match.address_text : "We deliver to this pincode",
              lat: match?.latitude ?? null,
              lng: match?.longitude ?? null,
              pincode,
              picked: true,
              source: "manual",
            });
            toast.success("Delivery pincode saved");
            onDone?.();
          }}
        >
          Apply
        </Button>
      </div>

      <div>
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Nearby stores
        </p>
        <div className="space-y-2">
          {stores.map((s) => {
            const km = point ? distanceKm(point, { lat: s.latitude, lng: s.longitude }) : null;
            const active = location?.lat === s.latitude && location?.lng === s.longitude;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => {
                  setLocation({
                    label: storeLabel(s.name),
                    detail: s.address_text,
                    lat: s.latitude,
                    lng: s.longitude,
                    pincode: s.pincode,
                    picked: true,
                    source: "store",
                  });
                  toast.success("Delivery store selected");
                  onDone?.();
                }}
                className={cn(
                  "flex w-full items-start gap-3 rounded-2xl border p-3 text-left transition-colors",
                  active ? "border-primary bg-primary-soft/50" : "border-border bg-card",
                )}
              >
                <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary-soft text-primary">
                  <StoreIcon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-foreground">
                    {s.name}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {s.address_text}, {s.city}
                  </span>
                  <span className="mt-1 block text-[11px] font-medium text-primary">
                    {km != null ? `${formatKm(km)} away · ` : ""}
                    {km != null ? `${etaMinutes(km)} min delivery` : s.opening_hours}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <Link
        to="/stores"
        onClick={() => onDone?.()}
        className="block rounded-2xl border border-dashed border-border px-4 py-3 text-center text-sm font-medium text-primary"
      >
        Open full store locator
      </Link>
    </div>
  );
}
