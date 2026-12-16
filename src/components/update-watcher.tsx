import { useEffect } from "react";
import { toast } from "sonner";

const CHECK_INTERVAL_MS = 5 * 60 * 1000;

function loadedEntryScript(): string | null {
  const script = document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]');
  return script ? script.src.split("/").pop() ?? null : null;
}

function latestEntryScript(html: string): string | null {
  const match = html.match(/\/assets\/index-[A-Za-z0-9_.-]+\.js/);
  return match ? match[0].split("/").pop() ?? null : null;
}

/**
 * Detects a newer deployment while the tab stays open and offers a refresh.
 * Compares the loaded entry bundle with the one referenced by the server HTML.
 */
export function UpdateWatcher() {
  useEffect(() => {
    if (typeof window === "undefined") return;
    let stopped = false;
    let notified = false;

    const check = async () => {
      if (stopped || notified || document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/", { cache: "no-store" });
        if (!res.ok) return;
        const latest = latestEntryScript(await res.text());
        const current = loadedEntryScript();
        if (!latest || !current || latest === current) return;
        notified = true;
        toast.info("A new version of the store is available.", {
          duration: Infinity,
          action: { label: "Refresh", onClick: () => window.location.reload() },
        });
      } catch {
        // Offline or transient failure - retry on the next tick.
      }
    };

    const timer = setInterval(check, CHECK_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return null;
}
