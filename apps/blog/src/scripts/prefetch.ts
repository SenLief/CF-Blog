const EXCLUDED_PREFIXES = ["/__preview/", "/media/", "/_astro/"];
const EXCLUDED_EXTENSIONS = [".xml", ".json"];
const DWELL_MS = 150;
const BATCH_SIZE = 2;
const BATCH_INTERVAL_MS = 300;
const MAX_VIEWPORT_PREFETCHES = 16;

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function shouldSkipPrefetch(): boolean {
  if (document.querySelector('meta[name="robots"][content*="noindex"]')) {
    return true;
  }
  const connection = (
    navigator as Navigator & { connection?: NetworkInformationLike }
  ).connection;
  if (connection?.saveData) return true;
  if (
    connection?.effectiveType === "slow-2g" ||
    connection?.effectiveType === "2g"
  ) {
    return true;
  }
  return false;
}

function supportsSpeculationRules(): boolean {
  return (
    typeof HTMLScriptElement !== "undefined" &&
    typeof HTMLScriptElement.supports === "function" &&
    HTMLScriptElement.supports("speculationrules")
  );
}

function supportsLinkPrefetch(): boolean {
  const link = document.createElement("link");
  return Boolean(link.relList?.supports?.("prefetch"));
}

function normalizePrefetchUrl(anchor: HTMLAnchorElement): string | null {
  if (
    anchor.hasAttribute("download") ||
    anchor.hasAttribute("data-no-prefetch") ||
    anchor.target === "_blank"
  ) {
    return null;
  }
  const rawHref = anchor.getAttribute("href");
  if (!rawHref || rawHref.startsWith("#")) return null;

  let url: URL;
  try {
    url = new URL(anchor.href, window.location.href);
  } catch {
    return null;
  }

  if (url.origin !== window.location.origin) return null;
  if (EXCLUDED_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
    return null;
  }
  const lowerPath = url.pathname.toLowerCase();
  if (EXCLUDED_EXTENSIONS.some((ext) => lowerPath.endsWith(ext))) {
    return null;
  }

  url.hash = "";
  const current = new URL(window.location.href);
  current.hash = "";
  if (url.href === current.href) return null;

  return url.href;
}

function appendSpeculationRules(rules: Record<string, unknown>): void {
  const script = document.createElement("script");
  script.type = "speculationrules";
  script.textContent = JSON.stringify(rules);
  document.head.appendChild(script);
}

function injectModeratePrerenderRules(): void {
  appendSpeculationRules({
    prerender: [
      {
        where: {
          and: [
            { href_matches: "/*" },
            { not: { href_matches: "/__preview/*" } },
            { not: { href_matches: "/media/*" } },
            { not: { href_matches: "/_astro/*" } },
            { not: { href_matches: "/*.xml" } },
            { not: { href_matches: "/*.json" } },
            {
              not: {
                selector_matches:
                  "[target='_blank'], [download], [data-no-prefetch]"
              }
            }
          ]
        },
        eagerness: "moderate"
      }
    ]
  });
}

function dispatchPrefetchBatch(urls: string[], useSpeculationRules: boolean): void {
  if (urls.length === 0) return;
  if (useSpeculationRules) {
    appendSpeculationRules({
      prefetch: [{ source: "list", urls }]
    });
    return;
  }
  for (const url of urls) {
    const link = document.createElement("link");
    link.rel = "prefetch";
    link.as = "document";
    link.href = url;
    document.head.appendChild(link);
  }
}

function startViewportPrefetch(useSpeculationRules: boolean): void {
  if (typeof IntersectionObserver === "undefined") return;

  const anchors = Array.from(
    document.querySelectorAll<HTMLAnchorElement>("header nav a[href], main a[href]")
  );
  const candidates = new Map<HTMLAnchorElement, { url: string; order: number }>();
  anchors.forEach((anchor, order) => {
    const url = normalizePrefetchUrl(anchor);
    if (url) candidates.set(anchor, { url, order });
  });
  if (candidates.size === 0) return;

  const dispatched = new Set<string>();
  const queued = new Map<string, number>();
  const dwellTimers = new Map<HTMLAnchorElement, number>();
  let flushTimer: number | null = null;

  const cleanup = () => {
    observer.disconnect();
    for (const timer of dwellTimers.values()) {
      window.clearTimeout(timer);
    }
    dwellTimers.clear();
    queued.clear();
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };

  const scheduleFlush = () => {
    if (document.hidden || flushTimer !== null || queued.size === 0) return;
    if (dispatched.size >= MAX_VIEWPORT_PREFETCHES) {
      cleanup();
      return;
    }
    flushTimer = window.setTimeout(() => {
      flushTimer = null;
      if (document.hidden) return;
      const remaining = MAX_VIEWPORT_PREFETCHES - dispatched.size;
      if (remaining <= 0) {
        cleanup();
        return;
      }
      const nextEntries = [...queued.entries()]
        .sort((a, b) => a[1] - b[1])
        .slice(0, Math.min(BATCH_SIZE, remaining));
      const batch: string[] = [];
      for (const [url] of nextEntries) {
        queued.delete(url);
        if (!dispatched.has(url)) {
          dispatched.add(url);
          batch.push(url);
        }
      }
      dispatchPrefetchBatch(batch, useSpeculationRules);
      if (dispatched.size >= MAX_VIEWPORT_PREFETCHES) {
        cleanup();
      } else if (queued.size > 0) {
        scheduleFlush();
      }
    }, BATCH_INTERVAL_MS);
  };

  const onVisibilityChange = () => {
    if (document.hidden) {
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
      return;
    }
    scheduleFlush();
  };

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const anchor = entry.target as HTMLAnchorElement;
        const candidate = candidates.get(anchor);
        if (!candidate) continue;

        if (entry.isIntersecting) {
          if (dispatched.has(candidate.url) || dwellTimers.has(anchor)) {
            continue;
          }
          const timer = window.setTimeout(() => {
            dwellTimers.delete(anchor);
            if (dispatched.has(candidate.url)) return;
            const existingOrder = queued.get(candidate.url);
            if (existingOrder === undefined || candidate.order < existingOrder) {
              queued.set(candidate.url, candidate.order);
            }
            scheduleFlush();
          }, DWELL_MS);
          dwellTimers.set(anchor, timer);
        } else {
          const timer = dwellTimers.get(anchor);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            dwellTimers.delete(anchor);
          }
          queued.delete(candidate.url);
        }
      }
    },
    { rootMargin: "100px" }
  );

  document.addEventListener("visibilitychange", onVisibilityChange);
  for (const anchor of candidates.keys()) {
    observer.observe(anchor);
  }
}

function initPrefetch(): void {
  if (shouldSkipPrefetch()) return;
  const useSpeculationRules = supportsSpeculationRules();
  const useLinkPrefetch = !useSpeculationRules && supportsLinkPrefetch();
  if (!useSpeculationRules && !useLinkPrefetch) return;

  if (useSpeculationRules) {
    injectModeratePrerenderRules();
  }
  startViewportPrefetch(useSpeculationRules);
}

function scheduleAfterLoad(): void {
  const runWhenIdle = () => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => initPrefetch(), { timeout: 2000 });
    } else {
      window.setTimeout(initPrefetch, 150);
    }
  };

  if (document.readyState === "complete") {
    runWhenIdle();
  } else {
    window.addEventListener("load", runWhenIdle, { once: true });
  }
}

scheduleAfterLoad();
