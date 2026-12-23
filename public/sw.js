// Network-only service worker for AI Allowance. It never stores pages, API replies or
// sign-in redirects. It only shows a plain page when the server cannot be reached.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(() => new Response(
      "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>AI Allowance offline</title><body style='margin:0;padding:24px;font-family:sans-serif;background:#0a0c10;color:#dfe5ee'><h2>AI Allowance is unreachable</h2><p>Check your connection and try again.</p><p><a style='color:inherit' href=''>Try again</a></p></body>",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
    ))
  );
});
