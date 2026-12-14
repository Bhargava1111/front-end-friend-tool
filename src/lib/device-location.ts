import { Capacitor } from "@capacitor/core";

export type DeviceCoords = {
  latitude: number;
  longitude: number;
  accuracy?: number;
};

function isInsecureMobileBrowser() {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  const isLocal = host === "localhost" || host === "127.0.0.1";
  return window.location.protocol === "http:" && !isLocal;
}

function isMobileBrowser() {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

/** "denied" | "granted" | "prompt" — null when the Permissions API can't tell (e.g. older Safari). */
export async function browserGpsPermissionState(): Promise<PermissionState | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.permissions?.query) return null;
    const status = await navigator.permissions.query({ name: "geolocation" });
    return status.state;
  } catch {
    return null;
  }
}

export function canUseBrowserGps(): boolean {
  if (Capacitor.isNativePlatform()) return true;
  if (typeof navigator === "undefined" || !navigator.geolocation) return false;
  return !isInsecureMobileBrowser();
}

export function locationErrorMessage(err?: GeolocationPositionError) {
  if (Capacitor.isNativePlatform()) {
    return "Couldn't get your location. Open phone Settings → Apps → Sri Mahalakshmi Stores → Permissions → Location → Allow.";
  }
  if (isInsecureMobileBrowser()) {
    return "GPS isn't available in the mobile browser on HTTP. Enter your pincode and tap the map to place your pin, or use the Android app.";
  }
  if (err?.code === 1) {
    return isMobileBrowser()
      ? "Location permission denied. Allow location access in your browser or phone settings."
      : "Location is blocked for this site. Click the icon at the left of the address bar → Location → Allow, then tap Locate me again.";
  }
  if (err?.code === 2) {
    return isMobileBrowser()
      ? "Couldn't get your location. Check that location services are on in phone settings and try again."
      : "Couldn't get your location. Check that Location is on in Windows Settings → Privacy → Location, then try again.";
  }
  return "Couldn't get your location. Enable GPS and try again.";
}

/** Device GPS — prefers a high-accuracy fix (street / door-level) like delivery apps. */
export async function getDeviceCoords(): Promise<DeviceCoords> {
  const first = await readOnce();
  if (first.accuracy && first.accuracy <= 25) return first;

  const improved = await waitForBetterFix(first);
  return improved ?? first;
}

async function readOnce(): Promise<DeviceCoords> {
  if (Capacitor.isNativePlatform()) {
    const { Geolocation } = await import("@capacitor/geolocation");
    let perm = await Geolocation.checkPermissions();
    if (perm.location !== "granted") {
      perm = await Geolocation.requestPermissions();
    }
    if (perm.location !== "granted") {
      throw new Error(locationErrorMessage());
    }
    try {
      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 20000,
      });
      return {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
      };
    } catch {
      throw new Error(locationErrorMessage());
    }
  }

  return new Promise((resolve, reject) => {
    if (!canUseBrowserGps()) {
      reject(new Error(locationErrorMessage()));
      return;
    }
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("Location is not available on this device"));
      return;
    }
    // Fail fast when the site is already blocked, so the user gets accurate
    // re-enable instructions instead of a doomed GPS request.
    browserGpsPermissionState().then((state) => {
      if (state === "denied") {
        reject(new Error(locationErrorMessage({ code: 1, message: "permission denied" })));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
          }),
        (err) => reject(new Error(locationErrorMessage(err))),
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
      );
    });
  });
}

async function waitForBetterFix(seed: DeviceCoords): Promise<DeviceCoords | null> {
  if (typeof navigator === "undefined" || !navigator.geolocation) return null;
  return new Promise((resolve) => {
    let best = seed;
    const done = (value: DeviceCoords | null) => {
      clearTimeout(timer);
      navigator.geolocation.clearWatch(watchId);
      resolve(value);
    };
    const timer = setTimeout(() => done(best.accuracy && best.accuracy < (seed.accuracy ?? 999) ? best : seed), 8000);
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const next = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        };
        if (!best.accuracy || (next.accuracy && next.accuracy < best.accuracy)) {
          best = next;
        }
        if (next.accuracy && next.accuracy <= 20) done(next);
      },
      () => done(best),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 },
    );
  });
}
