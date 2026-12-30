/* DANNYREESE70 Offline Music service worker */
const VERSION = "v6";
const SHELL_CACHE = "dr70-offline-music-shell-" + VERSION;
const AUDIO_CACHE = "dr70-offline-music-audio-v1";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./songs.json",
  "./search-index.json",
  "./manifest.webmanifest",
  "./favicon.png",
  "./apple-touch-icon.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png",
  "./img/artist.webp",
  "./img/og-image.jpg"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await cache.addAll(SHELL.map((p) => new Request(p, { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith("dr70-offline-music-shell-") && n !== SHELL_CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || "");
  if (!m) return null;
  let start, end;
  if (m[1] === "" && m[2] === "") return null;
  if (m[1] === "") { // suffix range
    const n = parseInt(m[2], 10);
    if (!n) return { unsatisfiable: true };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === "" ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (start >= size || start > end) return { unsatisfiable: true };
  return { start, end };
}

async function audioResponse(request) {
  const url = new URL(request.url);
  const cache = await caches.open(AUDIO_CACHE);
  let full = await cache.match(url.pathname, { ignoreSearch: true });
  if (!full) {
    // Not saved yet: try the network (online streaming). Cache API cannot store 206s, so fetch the full file.
    try {
      const res = await fetch(url.href, { cache: "no-store" });
      if (!res.ok) return res;
      full = res;
    } catch (e) {
      return new Response("Offline and this song is not saved.", { status: 504, statusText: "Offline" });
    }
  }
  const range = request.headers.get("range");
  if (!range) {
    const buf = await full.clone().arrayBuffer();
    return new Response(buf, { status: 200, headers: { "Content-Type": "audio/mpeg", "Content-Length": String(buf.byteLength), "Accept-Ranges": "bytes" } });
  }
  const buf = await full.clone().arrayBuffer();
  const size = buf.byteLength;
  const r = parseRange(range, size);
  if (!r) return new Response(buf, { status: 200, headers: { "Content-Type": "audio/mpeg", "Content-Length": String(size), "Accept-Ranges": "bytes" } });
  if (r.unsatisfiable) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  const slice = buf.slice(r.start, r.end + 1);
  return new Response(slice, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(slice.byteLength),
      "Content-Range": "bytes " + r.start + "-" + r.end + "/" + size,
      "Accept-Ranges": "bytes"
    }
  });
}

async function cleanResponse(res) {
  if (!res || !res.redirected) return res;
  const body = await res.blob();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

async function shellResponse(request) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(request.url);
  if (url.searchParams.get("find") === "1") {
    try {
      const res = await fetch(url.pathname, { cache: "no-store" });
      if (res && res.ok) {
        await cache.put(new Request(new URL(url.pathname, self.location.origin).href), res.clone());
        return res;
      }
      throw new Error("Catalog unavailable");
    } catch (e) {
      const cached = await cache.match(new URL(url.pathname, self.location.origin).href);
      return cached ? cleanResponse(cached) : new Response("Offline", { status: 503 });
    }
  }
  let key = request;
  if (request.mode === "navigate") key = "./index.html";
  const cached = await cache.match(key, { ignoreSearch: true });
  if (cached) {
    // Refresh in the background when online.
    fetch(request).then((res) => { if (res && res.ok && request.method === "GET" && request.mode !== "navigate") cache.put(request, res.clone()); else if (res && res.ok && request.mode === "navigate") cache.put("./index.html", res.clone()); }).catch(() => {});
    return cleanResponse(cached);
  }
  try {
    const res = await fetch(request);
    if (res && res.ok && url.origin === self.location.origin) cache.put(key, res.clone());
    return res;
  } catch (e) {
    if (request.mode === "navigate") {
      const idx = await cache.match("./index.html");
      if (idx) return idx;
    }
    return new Response("Offline", { status: 503 });
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;
  if (/\/songs\/[^/]+\.mp3$/.test(url.pathname)) {
    event.respondWith(audioResponse(request));
    return;
  }
  event.respondWith(shellResponse(request));
});
