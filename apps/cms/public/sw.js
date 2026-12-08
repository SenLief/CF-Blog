const ASSET_CACHE = "cf-blog-cms-assets-v1";

const OFFLINE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="theme-color" content="#f6f5f1" />
  <title>离线 · 发碎念</title>
  <style>
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px; background: #f6f5f1; color: #1b1b1a; font-family: system-ui, -apple-system, sans-serif; }
    main { max-width: 360px; width: 100%; border: 1px solid #e4e1da; border-radius: 10px; padding: 24px; background: #fff; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 18px; color: #77756f; font-size: 13px; line-height: 1.6; }
    button { border: 0; border-radius: 7px; padding: 9px 16px; background: #1d4ed8; color: #fff; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <main>
    <h1>当前处于离线状态</h1>
    <p>未发送的碎念草稿已保留在本地，恢复网络后重新加载即可继续。</p>
    <button type="button" onclick="location.reload()">重新加载</button>
  </main>
</body>
</html>`;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== ASSET_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(OFFLINE_HTML, {
            status: 503,
            headers: { "Content-Type": "text/html; charset=utf-8" }
          })
      )
    );
    return;
  }

  if (!url.pathname.startsWith("/assets/")) return;

  event.respondWith(
    caches.open(ASSET_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      const contentType = response.headers.get("content-type") ?? "";
      if (
        response.ok &&
        response.type === "basic" &&
        !contentType.includes("text/html")
      ) {
        cache.put(request, response.clone()).catch(() => undefined);
      }
      return response;
    })
  );
});
