(() => {
  "use strict";
  const AUDIO_CACHE = "dr70-offline-music-audio-v1";
  const DB_NAME = "dr70-offline-music";
  const $ = (id) => document.getElementById(id);
  const audio = $("audio");
  const listEl = $("songList");

  let danny = [];          // DANNYREESE70 catalog (songs.json)
  let imported = [];       // user songs stored in IndexedDB: {id,title,artist,blob,bytes,duration,type,source,added}
  let playlists = [];      // {id,name,songIds:[]}
  let library = [];        // danny + imported
  let view = [];           // songs shown/played in the current view (library or one playlist)
  let viewPlaylistId = null;
  let order = [];          // playback order (indices into view)
  let pos = -1;
  let shuffle = false;
  let repeat = "off";      // off | all | one
  let saved = new Set();   // danny song ids saved in the Cache API
  const savedBytes = new Map();
  const saving = new Set();
  let downloading = false;
  let deferredInstall = null;
  let seeking = false;
  let currentUrl = null;   // object URL for the imported song now loaded
  let editingId = null;
  let persistAsked = false;
  const blobUrls = new Map();

  const fmt = (s) => {
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  };
  const mb = (b) => (b / 1048576).toFixed(1) + " MB";
  const abs = (p) => new URL(p, location.href).href;
  const uid = (p) => p + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const isImported = (s) => !!s && s.kind === "imported";
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- IndexedDB ----------
  let dbPromise = null;
  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) { reject(new Error("IndexedDB unavailable")); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains("songs")) d.createObjectStore("songs", { keyPath: "id" });
        if (!d.objectStoreNames.contains("playlists")) d.createObjectStore("playlists", { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  async function idbAll(store) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const r = d.transaction(store, "readonly").objectStore(store).getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => reject(r.error);
    });
  }
  async function idbPut(store, value) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(store, "readwrite");
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbDelete(store, key) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(store, "readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function requestPersist() {
    if (persistAsked) return;
    persistAsked = true;
    try {
      if (navigator.storage && navigator.storage.persist) {
        const already = navigator.storage.persisted ? await navigator.storage.persisted() : false;
        const ok = already || (await navigator.storage.persist());
        $("persistNote").textContent = ok
          ? "Storage is persistent: the browser will keep saved songs unless you remove them."
          : "Storage is best-effort: the browser may clear saved songs if the device runs very low on space.";
      }
    } catch (e) {}
  }

  // ---------- service worker ----------
  async function registerSW() {
    if (!("serviceWorker" in navigator)) return null;
    try {
      const reg = await navigator.serviceWorker.register("sw.js", { scope: "./" });
      await navigator.serviceWorker.ready;
      return reg;
    } catch (e) {
      console.warn("Service worker registration failed", e);
      return null;
    }
  }

  // ---------- DANNYREESE70 offline cache ----------
  async function refreshSaved() {
    saved = new Set();
    if ("caches" in window) {
      const cache = await caches.open(AUDIO_CACHE);
      const keys = await cache.keys();
      const byPath = new Map(keys.map((r) => [new URL(r.url).pathname, r]));
      for (const s of danny) {
        const req = byPath.get(new URL(abs(s.src)).pathname);
        if (!req) continue;
        saved.add(s.id);
        if (!savedBytes.has(s.id)) {
          const res = await cache.match(req);
          const len = res && res.headers.get("Content-Length");
          savedBytes.set(s.id, len ? Number(len) : (res ? (await res.clone().arrayBuffer()).byteLength : s.bytes));
        }
      }
    }
    for (const id of [...savedBytes.keys()]) if (!saved.has(id)) savedBytes.delete(id);
    renderSaved();
  }

  function dannySavedBytes() {
    let n = 0;
    saved.forEach((id) => n += savedBytes.get(id) || 0);
    return n;
  }
  function importedBytes() { return imported.reduce((a, s) => a + (s.bytes || 0), 0); }

  function renderRow(s) {
    if (isImported(s)) return;
    findSync();
    const yes = saved.has(s.id);
    const el = document.querySelector('[data-saved="' + s.id + '"]');
    if (el) {
      el.textContent = yes ? "✓ Saved offline · " + mb(savedBytes.get(s.id) || s.bytes) : "Not saved · " + mb(s.bytes);
      el.classList.toggle("yes", yes);
    }
    const sb = document.querySelector('[data-save="' + s.id + '"]');
    if (sb) {
      const busy = saving.has(s.id);
      sb.hidden = yes;
      sb.disabled = busy || downloading;
      sb.textContent = busy ? "Saving…" : "Save Offline";
    }
    const rb = document.querySelector('[data-remove="' + s.id + '"]');
    if (rb) { rb.hidden = !yes; rb.disabled = downloading; }
  }

  function renderSaved() {
    findSync();
    danny.forEach(renderRow);
    const dBytes = dannySavedBytes();
    const iBytes = importedBytes();
    $("savedCount").textContent = saved.size + " of " + danny.length + " DANNYREESE70 songs saved";
    $("totalUsed").textContent = "Offline storage used: " + mb(dBytes + iBytes) +
      " (DANNYREESE70 songs: " + mb(dBytes) + ", " + saved.size + " saved · My songs: " + mb(iBytes) + ", " + imported.length + ")";
    $("removeAllBtn").disabled = downloading || saved.size === 0;
    if (!downloading) {
      const pct = danny.length ? Math.round((saved.size / danny.length) * 100) : 0;
      setProgress(pct);
      if (saved.size === danny.length && danny.length) {
        $("progressText").textContent = "All " + danny.length + " DANNYREESE70 songs are saved offline (" + mb(dBytes) + "). They play with no internet.";
        $("downloadAllBtn").textContent = "All DANNYREESE70 songs saved offline";
      } else {
        $("downloadAllBtn").textContent = saved.size ? "Download the rest for offline" : "Download All";
        $("progressText").textContent = saved.size
          ? saved.size + " DANNYREESE70 song" + (saved.size > 1 ? "s" : "") + " saved offline (" + mb(dBytes) + ")."
          : "Songs save to this device only. Nothing is uploaded.";
      }
      $("downloadAllBtn").disabled = danny.length > 0 && saved.size === danny.length;
    }
  }

  function setProgress(pct) {
    $("progressBar").style.width = pct + "%";
    $("progressWrap").setAttribute("aria-valuenow", String(pct));
  }

  async function cacheSong(cache, song, onBytes) {
    const url = abs(song.src);
    if (await cache.match(url)) return true;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    if (res.body && res.body.getReader && onBytes) {
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        onBytes(value.byteLength);
      }
      const blob = new Blob(chunks, { type: "audio/mpeg" });
      await cache.put(url, new Response(blob, { status: 200, headers: { "Content-Type": "audio/mpeg", "Content-Length": String(blob.size) } }));
    } else {
      await cache.put(url, res);
    }
    return true;
  }

  async function downloadAll() {
    if (downloading || !("caches" in window)) return;
    downloading = true;
    requestPersist();
    const btn = $("downloadAllBtn");
    btn.disabled = true;
    btn.textContent = "Downloading…";
    danny.forEach(renderRow);
    const cache = await caches.open(AUDIO_CACHE);
    const total = danny.reduce((a, s) => a + s.bytes, 0);
    let done = danny.filter((s) => saved.has(s.id)).reduce((a, s) => a + s.bytes, 0);
    let failed = 0;
    for (let i = 0; i < danny.length; i++) {
      const s = danny[i];
      if (saved.has(s.id)) continue;
      $("progressText").textContent = "Downloading " + (i + 1) + " of " + danny.length + ": " + s.title + " (" + mb(done) + " of " + mb(total) + ")";
      try {
        let got = 0;
        await cacheSong(cache, s, (n) => { got += n; setProgress(Math.min(100, Math.round(((done + got) / total) * 100))); });
        done += s.bytes;
        saved.add(s.id);
        savedBytes.set(s.id, s.bytes);
        renderRow(s);
        $("savedCount").textContent = saved.size + " of " + danny.length + " DANNYREESE70 songs saved";
      } catch (e) {
        failed++;
      }
      setProgress(Math.min(100, Math.round((done / total) * 100)));
    }
    downloading = false;
    await refreshSaved();
    if (failed) {
      $("progressText").textContent = failed + " song" + (failed > 1 ? "s" : "") + " could not be downloaded. Check your connection and tap Download All again.";
      btn.disabled = false;
    }
  }

  async function saveOne(s) {
    if (!("caches" in window) || downloading || saving.has(s.id) || saved.has(s.id)) return;
    saving.add(s.id);
    requestPersist();
    renderRow(s);
    try {
      const cache = await caches.open(AUDIO_CACHE);
      await cacheSong(cache, s, null);
      const res = await cache.match(abs(s.src));
      const len = res && res.headers.get("Content-Length");
      savedBytes.set(s.id, len ? Number(len) : s.bytes);
      saved.add(s.id);
      saving.delete(s.id);
      renderSaved();
    } catch (e) {
      saving.delete(s.id);
      renderRow(s);
      const el = document.querySelector('[data-saved="' + s.id + '"]');
      if (el) el.textContent = navigator.onLine ? "Could not save. Try again." : "You are offline. Connect to save this song.";
    }
  }

  async function removeOne(s) {
    if (!("caches" in window) || downloading) return;
    const cache = await caches.open(AUDIO_CACHE);
    await cache.delete(abs(s.src));
    saved.delete(s.id);
    savedBytes.delete(s.id);
    renderSaved();
  }

  async function removeAll() {
    if (downloading || !("caches" in window)) return;
    await caches.delete(AUDIO_CACHE);
    savedBytes.clear();
    await refreshSaved();
    $("progressText").textContent = "DANNYREESE70 offline songs removed from this device. Your own added songs are kept. Tap Download All or Save Offline to save them again.";
  }

  // ---------- tags / metadata ----------
  function decodeText(bytes, enc) {
    try {
      if (enc === 1) return new TextDecoder("utf-16").decode(bytes);
      if (enc === 2) return new TextDecoder("utf-16be").decode(bytes);
      if (enc === 3) return new TextDecoder("utf-8").decode(bytes);
      return new TextDecoder("windows-1252").decode(bytes);
    } catch (e) { return ""; }
  }
  function clean(t) { return (t || "").replace(/\0.*$/s, "").trim(); }
  function readTags(buf) {
    const out = {};
    const b = new Uint8Array(buf);
    try {
      if (b.length > 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
        const ver = b[3];
        const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
        let p = 10;
        const end = Math.min(b.length, 10 + size);
        while (p + 10 <= end) {
          const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
          if (!/^[A-Z0-9]{4}$/.test(id)) break;
          let fsize;
          if (ver === 4) fsize = ((b[p + 4] & 0x7f) << 21) | ((b[p + 5] & 0x7f) << 14) | ((b[p + 6] & 0x7f) << 7) | (b[p + 7] & 0x7f);
          else fsize = (b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7];
          if (fsize <= 0 || p + 10 + fsize > end) break;
          if (id === "TIT2" || id === "TPE1") {
            const enc = b[p + 10];
            const text = clean(decodeText(b.subarray(p + 11, p + 10 + fsize), enc));
            if (id === "TIT2") out.title = text; else out.artist = text;
          }
          p += 10 + fsize;
        }
      }
      if ((!out.title || !out.artist) && b.length > 128) {
        const t = b.subarray(b.length - 128);
        if (t[0] === 0x54 && t[1] === 0x41 && t[2] === 0x47) {
          if (!out.title) out.title = clean(decodeText(t.subarray(3, 33), 0));
          if (!out.artist) out.artist = clean(decodeText(t.subarray(33, 63), 0));
        }
      }
    } catch (e) {}
    return out;
  }
  function titleFromName(name) {
    return String(name || "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_]+/g, " ").trim() || "Untitled song";
  }
  function probeDuration(blob) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const a = new Audio();
      const done = (d) => { URL.revokeObjectURL(url); resolve(isFinite(d) ? d : 0); };
      a.preload = "metadata";
      a.onloadedmetadata = () => done(a.duration);
      a.onerror = () => done(0);
      setTimeout(() => done(a.duration), 8000);
      a.src = url;
    });
  }

  // ---------- adding songs ----------
  const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus)$/i;
  function looksLikeAudio(file) {
    return (file.type && file.type.startsWith("audio/")) || AUDIO_EXT.test(file.name || "") || file.type === "application/ogg";
  }
  function setAddStatus(msg, kind) {
    const el = $("addStatus");
    el.textContent = msg;
    el.className = "add-status" + (kind ? " " + kind : "");
  }

  async function addBlob(blob, name, source, typeHint) {
    const head = await blob.slice(0, Math.min(blob.size, 512 * 1024)).arrayBuffer();
    const tags = readTags(head);
    let tail = {};
    if ((!tags.title || !tags.artist) && blob.size > 128) {
      tail = readTags(await blob.slice(blob.size - 128).arrayBuffer());
    }
    const duration = await probeDuration(blob);
    const rec = {
      id: uid("my"),
      kind: "imported",
      title: tags.title || tail.title || titleFromName(name),
      artist: tags.artist || tail.artist || "Unknown artist",
      blob: blob,
      bytes: blob.size,
      duration: Math.round(duration * 10) / 10,
      type: blob.type || typeHint || "",
      source: source,
      fileName: name || "",
      added: Date.now()
    };
    await idbPut("songs", rec);
    imported.push(rec);
    return rec;
  }

  async function importFiles(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    requestPersist();
    let ok = 0; const skipped = [];
    for (const f of files) {
      if (!looksLikeAudio(f)) { skipped.push(f.name); continue; }
      setAddStatus("Adding " + f.name + "…");
      try { await addBlob(f, f.name, "file"); ok++; } catch (e) { skipped.push(f.name); }
    }
    rebuildLibrary();
    renderAll();
    let msg = ok ? "Added " + ok + " song" + (ok > 1 ? "s" : "") + " to your library. They are stored on this device only." : "";
    if (skipped.length) msg += (msg ? " " : "") + "Skipped (not an audio file): " + skipped.join(", ");
    setAddStatus(msg, ok ? "ok" : "warn");
  }

  const BLOCKED_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|spotify\.com|music\.apple\.com|soundcloud\.com|tiktok\.com)$/i;
  async function addFromUrl() {
    const input = $("urlInput");
    const raw = input.value.trim();
    if (!raw) { setAddStatus("Paste a direct link to an audio file first.", "warn"); return; }
    let u;
    try { u = new URL(raw); } catch (e) { setAddStatus("That doesn't look like a web address. Paste a direct link to an audio file, like https://example.com/song.mp3", "warn"); return; }
    if (!/^https?:$/.test(u.protocol)) { setAddStatus("Only http:// or https:// links can be added.", "warn"); return; }
    if (BLOCKED_HOSTS.test(u.hostname)) {
      setAddStatus("Songs can't be pulled from YouTube, Spotify, or other streaming services. If you have the audio file on your device, use Import audio files instead.", "warn");
      return;
    }
    const btn = $("urlBtn");
    btn.disabled = true;
    setAddStatus("Downloading from " + u.hostname + "…");
    requestPersist();
    try {
      const res = await fetch(u.href, { mode: "cors", credentials: "omit", cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const type = (res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      const blob = await res.blob();
      const name = decodeURIComponent((u.pathname.split("/").pop() || "").trim()) || "song";
      const audioish = type.startsWith("audio/") || type === "application/ogg" || type === "application/octet-stream" || type === "" || AUDIO_EXT.test(name);
      if (!audioish || /text\/html/.test(type)) throw new Error("not audio");
      const stored = blob.type ? blob : new Blob([blob], { type: type || "audio/mpeg" });
      const rec = await addBlob(stored, name, "url", type);
      rec.sourceUrl = u.href;
      await idbPut("songs", rec);
      rebuildLibrary();
      renderAll();
      input.value = "";
      setAddStatus('Added "' + rec.title + '" (' + mb(rec.bytes) + "). It is saved on this device and plays offline.", "ok");
    } catch (e) {
      setAddStatus("Couldn't download that link. The site hosting the file doesn't allow other websites to download it (or the link isn't a direct audio file). Download the file to your device, then use Import audio files above.", "warn");
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- library ----------
  function rebuildLibrary() {
    imported.forEach((s) => { s.kind = "imported"; });
    danny.forEach((s) => { s.kind = "danny"; s.artist = "DANNYREESE70"; });
    library = danny.concat(imported);
    const byId = new Map(library.map((s) => [s.id, s]));
    if (viewPlaylistId) {
      const pl = playlists.find((p) => p.id === viewPlaylistId);
      if (pl) view = pl.songIds.map((id) => byId.get(id)).filter(Boolean);
      else { viewPlaylistId = null; view = library.slice(); }
    } else {
      view = library.slice();
    }
  }

  function buildOrder(keepSongId) {
    const idx = view.map((_, i) => i);
    if (shuffle) {
      for (let i = idx.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [idx[i], idx[j]] = [idx[j], idx[i]];
      }
      if (keepSongId != null) {
        const k = idx.findIndex((i) => view[i].id === keepSongId);
        if (k >= 0) { const v = idx.splice(k, 1)[0]; idx.unshift(v); }
      }
    }
    order = idx;
    pos = keepSongId != null ? order.findIndex((i) => view[i].id === keepSongId) : -1;
  }

  const currentSong = () => (pos >= 0 && pos < order.length ? view[order[pos]] : null);

  function songUrl(s) {
    if (!isImported(s)) return s.src;
    if (!blobUrls.has(s.id)) blobUrls.set(s.id, URL.createObjectURL(s.blob));
    return blobUrls.get(s.id);
  }

  function renderAll() {
    renderViewBar();
    renderList();
    renderPlaylists();
    renderSaved();
    markCurrent();
  }

  function renderViewBar() {
    const sel = $("viewSelect");
    sel.innerHTML = "";
    const o0 = document.createElement("option");
    o0.value = "";
    o0.textContent = "All songs (" + library.length + ")";
    sel.appendChild(o0);
    playlists.forEach((p) => {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = "Playlist: " + p.name + " (" + p.songIds.length + ")";
      sel.appendChild(o);
    });
    sel.value = viewPlaylistId || "";
    const pl = playlists.find((p) => p.id === viewPlaylistId);
    $("playViewBtn").textContent = pl ? "▶ Play playlist" : "▶ Play all";
    $("viewLabel").textContent = pl ? 'Playing from playlist "' + pl.name + '"' : "Showing all songs";
  }

  function playlistMenu(s) {
    if (!playlists.length) return null;
    const sel = document.createElement("select");
    sel.className = "pl-add";
    sel.dataset.pladd = s.id;
    sel.setAttribute("aria-label", "Add " + s.title + " to a playlist");
    const first = document.createElement("option");
    first.value = "";
    first.textContent = "+ Add to playlist";
    sel.appendChild(first);
    playlists.forEach((p) => {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.name + (p.songIds.includes(s.id) ? " ✓" : "");
      sel.appendChild(o);
    });
    sel.addEventListener("change", async () => {
      const pl = playlists.find((p) => p.id === sel.value);
      sel.value = "";
      if (!pl) return;
      if (!pl.songIds.includes(s.id)) { pl.songIds.push(s.id); await idbPut("playlists", pl); }
      rebuildLibrary();
      renderAll();
      setPlStatus('Added "' + s.title + '" to "' + pl.name + '".');
    });
    return sel;
  }

  function renderList() {
    listEl.innerHTML = "";
    const pl = playlists.find((p) => p.id === viewPlaylistId);
    if (!view.length) {
      const li = document.createElement("li");
      li.className = "song empty";
      li.textContent = pl ? "This playlist is empty. Choose \"All songs\" above, then use \"+ Add to playlist\" on any song." : "No songs yet.";
      listEl.appendChild(li);
    }
    view.forEach((s, i) => {
      const li = document.createElement("li");
      li.className = "song" + (isImported(s) ? " mine" : "");
      li.dataset.index = String(i);
      li.dataset.id = s.id;
      const main = document.createElement("div");
      main.className = "song-main";
      let libraryCredit = null;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "song-btn";
      b.setAttribute("aria-label", "Play " + s.title);
      b.innerHTML = '<span class="song-num">' + (i + 1) + '</span><span class="song-text"><span class="song-title"></span><span class="song-artist"></span></span><span class="song-dur">' + (s.duration ? fmt(s.duration) : "") + "</span>";
      b.querySelector(".song-title").textContent = s.title;
      b.querySelector(".song-artist").textContent = isImported(s) ? (s.artist || "Unknown artist") + (s.license ? " · " + s.source + " · " + s.license : " · My song") : "DANNYREESE70";
      b.addEventListener("click", () => playSongId(s.id));
      main.appendChild(b);
      if (isImported(s) && s.license && s.sourceUrl) {
        const credit = document.createElement("div");
        credit.className = "library-credit";
        const src = document.createElement("a");
        src.href = s.sourceUrl; src.target = "_blank"; src.rel = "noopener noreferrer";
        src.textContent = s.source;
        credit.appendChild(src);
        if (s.licenseUrl) {
          credit.appendChild(document.createTextNode(" · "));
          const lic = document.createElement("a");
          lic.href = s.licenseUrl; lic.target = "_blank"; lic.rel = "noopener noreferrer license";
          lic.textContent = s.license + " · Free tracks belong to their artists.";
          credit.appendChild(lic);
        }
        // Append after constructing the row below.
        libraryCredit = credit;
      }

      const acts = document.createElement("div");
      acts.className = "song-actions";
      if (isImported(s)) {
        const sv = document.createElement("span");
        sv.className = "saved yes";
        sv.dataset.saved = s.id;
        sv.textContent = "✓ Saved offline · " + mb(s.bytes);
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "mini-btn";
        edit.dataset.edit = s.id;
        edit.textContent = "Edit";
        edit.setAttribute("aria-label", "Edit title and artist of " + s.title);
        edit.addEventListener("click", () => { editingId = editingId === s.id ? null : s.id; renderList(); markCurrent(); });
        const del = document.createElement("button");
        del.type = "button";
        del.className = "mini-btn remove-btn";
        del.dataset.delete = s.id;
        del.textContent = "Delete";
        del.setAttribute("aria-label", "Delete " + s.title + " from this device");
        del.addEventListener("click", () => deleteImported(s));
        acts.append(sv, edit, del);
      } else {
        const sv = document.createElement("span");
        sv.className = "saved";
        sv.dataset.saved = s.id;
        sv.textContent = "Not saved · " + mb(s.bytes);
        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "mini-btn save-btn";
        saveBtn.dataset.save = s.id;
        saveBtn.textContent = "Save Offline";
        saveBtn.setAttribute("aria-label", "Save " + s.title + " offline");
        saveBtn.addEventListener("click", () => saveOne(s));
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "mini-btn remove-btn";
        rmBtn.dataset.remove = s.id;
        rmBtn.textContent = "Remove";
        rmBtn.hidden = true;
        rmBtn.setAttribute("aria-label", "Remove " + s.title + " from offline storage");
        rmBtn.addEventListener("click", () => removeOne(s));
        const dl = document.createElement("a");
        dl.className = "file-link";
        dl.href = s.src;
        dl.setAttribute("download", "DANNYREESE70 - " + s.title.replace(/[\\/:*?"<>|]/g, "") + ".mp3");
        dl.textContent = "Save file to device";
        dl.setAttribute("aria-label", "Save file to device: " + s.title + " MP3");
        acts.append(sv, saveBtn, rmBtn, dl);
      }
      if (pl) {
        const rp = document.createElement("button");
        rp.type = "button";
        rp.className = "mini-btn";
        rp.dataset.plremove = s.id;
        rp.textContent = "Remove from playlist";
        rp.addEventListener("click", async () => {
          pl.songIds = pl.songIds.filter((id) => id !== s.id);
          await idbPut("playlists", pl);
          rebuildLibrary();
          renderAll();
        });
        acts.appendChild(rp);
      } else {
        const menu = playlistMenu(s);
        if (menu) acts.appendChild(menu);
      }
      li.append(main, acts);
      if (libraryCredit) li.appendChild(libraryCredit);

      if (isImported(s) && editingId === s.id) {
        const form = document.createElement("form");
        form.className = "edit-form";
        form.innerHTML = '<label>Title <input name="title" maxlength="120"></label><label>Artist <input name="artist" maxlength="120"></label><button type="submit" class="mini-btn save-btn">Save</button><button type="button" class="mini-btn cancel">Cancel</button>';
        form.elements.title.value = s.title;
        form.elements.artist.value = s.artist || "";
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          s.title = form.elements.title.value.trim() || s.title;
          s.artist = form.elements.artist.value.trim() || "Unknown artist";
          await idbPut("songs", s);
          editingId = null;
          renderList();
          markCurrent();
          const cur = currentSong();
          if (cur && cur.id === s.id) { $("nowTitle").textContent = cur.title; $("nowArtist").textContent = cur.artist; setMediaSession(cur); }
        });
        form.querySelector(".cancel").addEventListener("click", () => { editingId = null; renderList(); markCurrent(); });
        li.appendChild(form);
      }
      listEl.appendChild(li);
    });
    $("songCount").textContent = "(" + view.length + " song" + (view.length === 1 ? "" : "s") + ")";
    danny.forEach(renderRow);
  }

  async function deleteImported(s) {
    if (!confirm('Delete "' + s.title + '" from this device? This removes your added song and takes it out of your playlists.')) return;
    const cur = currentSong();
    if (cur && cur.id === s.id) { audio.pause(); audio.removeAttribute("src"); audio.load(); $("nowTitle").textContent = "Pick a song"; pos = -1; }
    await idbDelete("songs", s.id);
    imported = imported.filter((x) => x.id !== s.id);
    for (const pl of playlists) {
      if (pl.songIds.includes(s.id)) { pl.songIds = pl.songIds.filter((id) => id !== s.id); await idbPut("playlists", pl); }
    }
    if (blobUrls.has(s.id)) { URL.revokeObjectURL(blobUrls.get(s.id)); blobUrls.delete(s.id); }
    const keep = cur && cur.id !== s.id ? cur.id : null;
    rebuildLibrary();
    buildOrder(keep);
    renderAll();
    setAddStatus('Deleted "' + s.title + '".', "ok");
  }

  // ---------- playlists ----------
  function setPlStatus(msg) { $("plStatus").textContent = msg || ""; }

  function renderPlaylists() {
    const ul = $("playlistList");
    ul.innerHTML = "";
    if (!playlists.length) {
      const li = document.createElement("li");
      li.className = "muted small";
      li.textContent = "No playlists yet. Create one, then add songs with \"+ Add to playlist\".";
      ul.appendChild(li);
    }
    playlists.forEach((p) => {
      const li = document.createElement("li");
      li.className = "playlist" + (p.id === viewPlaylistId ? " active" : "");
      li.dataset.pl = p.id;
      const name = document.createElement("span");
      name.className = "pl-name";
      name.textContent = p.name + " (" + p.songIds.length + ")";
      const open = document.createElement("button");
      open.type = "button"; open.className = "mini-btn"; open.textContent = "Open";
      open.dataset.plopen = p.id;
      open.addEventListener("click", () => setView(p.id));
      const play = document.createElement("button");
      play.type = "button"; play.className = "mini-btn save-btn"; play.textContent = "▶ Play";
      play.dataset.plplay = p.id;
      play.addEventListener("click", () => playPlaylist(p.id));
      const ren = document.createElement("button");
      ren.type = "button"; ren.className = "mini-btn"; ren.textContent = "Rename";
      ren.dataset.plrename = p.id;
      ren.addEventListener("click", async () => {
        const n = prompt("New name for this playlist:", p.name);
        if (n && n.trim()) { p.name = n.trim().slice(0, 80); await idbPut("playlists", p); renderAll(); }
      });
      const del = document.createElement("button");
      del.type = "button"; del.className = "mini-btn remove-btn"; del.textContent = "Delete";
      del.datasetpldelete = p.id;
      del.setAttribute("data-pldelete", p.id);
      del.addEventListener("click", async () => {
        if (!confirm('Delete the playlist "' + p.name + '"? The songs themselves stay in your library.')) return;
        await idbDelete("playlists", p.id);
        playlists = playlists.filter((x) => x.id !== p.id);
        if (viewPlaylistId === p.id) viewPlaylistId = null;
        rebuildLibrary();
        renderAll();
      });
      li.append(name, open, play, ren, del);
      ul.appendChild(li);
    });
  }

  async function createPlaylist(name) {
    const n = (name || "").trim().slice(0, 80);
    if (!n) { setPlStatus("Type a name for the new playlist."); return; }
    const pl = { id: uid("pl"), name: n, songIds: [], created: Date.now() };
    await idbPut("playlists", pl);
    playlists.push(pl);
    renderAll();
    setPlStatus('Created playlist "' + n + '". Now use "+ Add to playlist" on any song.');
  }

  function setView(id) {
    const cur = currentSong();
    viewPlaylistId = id || null;
    rebuildLibrary();
    buildOrder(cur ? cur.id : null);
    renderAll();
    $("songsHeading").scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function playPlaylist(id) {
    viewPlaylistId = id;
    rebuildLibrary();
    buildOrder(null);
    renderAll();
    if (view.length) { pos = 0; loadSong(currentSong(), true); }
  }

  // ---------- playback ----------
  function markCurrent() {
    const cur = currentSong();
    document.querySelectorAll(".song").forEach((li) => {
      li.classList.toggle("current", !!cur && li.dataset.id === cur.id);
    });
  }

  function loadSong(song, autoplay) {
    audio.src = songUrl(song);
    $("nowTitle").textContent = song.title;
    $("nowArtist").textContent = isImported(song) ? (song.artist || "Unknown artist") : "DANNYREESE70";
    $("seekBar").value = "0";
    $("curTime").textContent = "0:00";
    $("durTime").textContent = song.duration ? fmt(song.duration) : "0:00";
    markCurrent();
    setMediaSession(song);
    if (autoplay) {
      const p = audio.play();
      if (p && p.catch) p.catch(() => {});
    }
  }

  function playSongIndex(i) {
    const s = view[i];
    if (s) playSongId(s.id);
  }

  function playSongId(id) {
    if (shuffle) buildOrder(id); else pos = order.findIndex((i) => view[i].id === id);
    const s = currentSong();
    if (s) loadSong(s, true);
  }

  function next(auto) {
    if (!view.length) return;
    if (pos < 0) { pos = 0; loadSong(currentSong(), true); return; }
    if (pos + 1 < order.length) pos++;
    else if (repeat === "all" || !auto) pos = 0;
    else { audio.pause(); audio.currentTime = 0; return; }
    loadSong(currentSong(), true);
  }

  function prev() {
    if (!view.length) return;
    if (pos < 0) { pos = 0; loadSong(currentSong(), true); return; }
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    pos = pos - 1 >= 0 ? pos - 1 : order.length - 1;
    loadSong(currentSong(), true);
  }

  function togglePlay() {
    if (!view.length) return;
    if (pos < 0 || !audio.getAttribute("src")) { if (pos < 0) pos = 0; loadSong(currentSong(), true); return; }
    if (audio.paused) { const p = audio.play(); if (p && p.catch) p.catch(() => {}); }
    else audio.pause();
  }

  function updatePlayIcon() {
    const playing = !audio.paused && !audio.ended;
    $("playIcon").hidden = playing;
    $("pauseIcon").hidden = !playing;
    $("playBtn").setAttribute("aria-label", playing ? "Pause" : "Play");
    $("playBtn").title = playing ? "Pause" : "Play";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
  }

  // ---------- media session ----------
  function setMediaSession(song) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title,
      artist: isImported(song) ? (song.artist || "Unknown artist") : "DANNYREESE70",
      album: "DANNYREESE70 Offline Music",
      artwork: [
        { src: abs("icon-192.png"), sizes: "192x192", type: "image/png" },
        { src: abs("icon-512.png"), sizes: "512x512", type: "image/png" },
        { src: abs("img/artist.webp"), sizes: "480x480", type: "image/webp" }
      ]
    });
  }

  function setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const safe = (name, fn) => { try { ms.setActionHandler(name, fn); } catch (e) {} };
    safe("play", () => { if (audio.paused) togglePlay(); });
    safe("pause", () => audio.pause());
    safe("previoustrack", prev);
    safe("nexttrack", () => next(false));
    safe("seekbackward", (d) => { audio.currentTime = Math.max(0, audio.currentTime - ((d && d.seekOffset) || 10)); });
    safe("seekforward", (d) => { audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + ((d && d.seekOffset) || 10)); });
    safe("seekto", (d) => { if (d && isFinite(d.seekTime)) audio.currentTime = d.seekTime; });
    safe("stop", () => { audio.pause(); audio.currentTime = 0; });
  }

  // ---------- network status ----------
  function updateNet() {
    const el = $("netStatus");
    const off = !navigator.onLine;
    el.textContent = off ? "Offline" : "Online";
    el.classList.toggle("offline", off);
    findNetwork();
  }

  // ---------- install & share ----------
  const SHARE_URL = "https://dannyreese70.com/offline-music/";
  let toastTimer = null;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3000);
  }

  function isInstalled() {
    return window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches ||
      window.matchMedia("(display-mode: minimal-ui)").matches ||
      navigator.standalone === true;
  }

  function setupShare() {
    $("shareBtn").addEventListener("click", async () => {
      if (navigator.share) {
        try {
          await navigator.share({
            title: "DANNYREESE70 Offline Music",
            text: "Listen to DANNYREESE70's music and your own songs, even with no internet.",
            url: SHARE_URL
          });
          return;
        } catch (e) {
          if (e && e.name === "AbortError") return;
        }
      }
      try {
        await navigator.clipboard.writeText(SHARE_URL);
        toast("Link copied");
      } catch (e) {
        const prev = document.activeElement;
        const ta = document.createElement("textarea");
        ta.value = SHARE_URL;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand("copy"); } catch (err) {}
        ta.remove();
        if (prev && prev.focus) prev.focus();
        if (ok) toast("Link copied");
        else window.prompt("Copy this link:", SHARE_URL);
      }
    });
  }

  function setupInstall() {
    const btn = $("installBtn");
    const guide = $("installGuide");
    const androidBtn = $("androidInstallBtn");
    const manual = $("androidManual");
    const guides = $("installGuides");
    const hint = $("installHint");
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    let installedNow = false;
    if (isIOS) guides.prepend($("iosGuide"));

    function sync() {
      const hidden = installedNow || isInstalled();
      guide.hidden = hidden;
      btn.hidden = hidden;
      if (hidden) hint.hidden = true;
    }
    function scrollToGuide() {
      guide.scrollIntoView({ block: "start", behavior: "smooth" });
    }
    async function promptInstall(fromGuide) {
      if (deferredInstall) {
        const e = deferredInstall;
        deferredInstall = null;
        manual.classList.remove("attention");
        try {
          await e.prompt();
          const choice = await e.userChoice;
          if (choice && choice.outcome === "accepted") { toast("Installing DANNYREESE70 Offline Music…"); }
        } catch (err) {
          manual.classList.add("attention");
        }
        return;
      }
      manual.classList.add("attention");
      if (!fromGuide) {
        scrollToGuide();
      } else {
        toast("Follow the steps below to install the app.");
      }
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstall = e;
      sync();
    });
    btn.addEventListener("click", () => {
      if (deferredInstall && !isIOS) promptInstall(false);
      else scrollToGuide();
    });
    androidBtn.addEventListener("click", () => promptInstall(true));
    window.addEventListener("appinstalled", () => {
      installedNow = true;
      deferredInstall = null;
      sync();
      toast("DANNYREESE70 Offline Music is installed.");
    });
    const mq = window.matchMedia("(display-mode: standalone)");
    if (mq.addEventListener) mq.addEventListener("change", sync);
    sync();
  }

  // ---------- add songs UI ----------
  function setupAddSongs() {
    const input = $("fileInput");
    $("importBtn").addEventListener("click", () => input.click());
    input.addEventListener("change", () => { importFiles(input.files); input.value = ""; });
    $("urlBtn").addEventListener("click", addFromUrl);
    $("urlInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addFromUrl(); } });
    const dz = $("dropZone");
    ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); }));
    ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); }));
    dz.addEventListener("drop", (e) => { if (e.dataTransfer && e.dataTransfer.files) importFiles(e.dataTransfer.files); });
    // dropping anywhere on the page also imports, but never navigates away to the file
    window.addEventListener("dragover", (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
    window.addEventListener("drop", (e) => { if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) { e.preventDefault(); if (!dz.contains(e.target)) importFiles(e.dataTransfer.files); } });

    $("plForm").addEventListener("submit", (e) => { e.preventDefault(); createPlaylist($("plName").value); $("plName").value = ""; });
    $("viewSelect").addEventListener("change", (e) => setView(e.target.value || null));
    $("playViewBtn").addEventListener("click", () => {
      buildOrder(null);
      if (view.length) { pos = 0; loadSong(currentSong(), true); }
    });
  }

  // ---------- events ----------
  function bind() {
    $("playBtn").addEventListener("click", togglePlay);
    $("nextBtn").addEventListener("click", () => next(false));
    $("prevBtn").addEventListener("click", prev);
    $("shuffleBtn").addEventListener("click", () => {
      shuffle = !shuffle;
      $("shuffleBtn").setAttribute("aria-pressed", String(shuffle));
      const cur = currentSong();
      buildOrder(cur ? cur.id : null);
    });
    $("repeatBtn").addEventListener("click", () => {
      repeat = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
      const b = $("repeatBtn");
      b.setAttribute("aria-pressed", String(repeat !== "off"));
      b.setAttribute("aria-label", "Repeat: " + repeat);
      b.title = "Repeat: " + repeat;
      $("repeatOne").hidden = repeat !== "one";
    });
    const seek = $("seekBar");
    seek.addEventListener("input", () => {
      seeking = true;
      const d = audio.duration || (currentSong() ? currentSong().duration : 0);
      $("curTime").textContent = fmt((seek.value / 1000) * d);
    });
    seek.addEventListener("change", () => {
      const d = audio.duration;
      if (isFinite(d) && d > 0) audio.currentTime = (seek.value / 1000) * d;
      seeking = false;
    });
    audio.addEventListener("timeupdate", () => {
      if (seeking) return;
      const d = audio.duration;
      $("curTime").textContent = fmt(audio.currentTime);
      if (isFinite(d) && d > 0) {
        seek.value = String(Math.round((audio.currentTime / d) * 1000));
        $("durTime").textContent = fmt(d);
      }
      if ("mediaSession" in navigator && navigator.mediaSession.setPositionState && isFinite(d) && d > 0) {
        try { navigator.mediaSession.setPositionState({ duration: d, playbackRate: audio.playbackRate, position: Math.min(audio.currentTime, d) }); } catch (e) {}
      }
    });
    audio.addEventListener("loadedmetadata", () => { if (isFinite(audio.duration)) $("durTime").textContent = fmt(audio.duration); });
    audio.addEventListener("play", updatePlayIcon);
    audio.addEventListener("pause", updatePlayIcon);
    audio.addEventListener("ended", () => {
      if (repeat === "one") { audio.currentTime = 0; const p = audio.play(); if (p && p.catch) p.catch(() => {}); return; }
      next(true);
      updatePlayIcon();
    });
    audio.addEventListener("error", () => {
      if (!audio.getAttribute("src")) return;
      const s = currentSong();
      if (s && !isImported(s) && !navigator.onLine && !saved.has(s.id)) {
        $("nowTitle").textContent = s.title + " (not saved offline)";
      }
    });
    $("downloadAllBtn").addEventListener("click", downloadAll);
    $("removeAllBtn").addEventListener("click", removeAll);
    window.addEventListener("online", updateNet);
    window.addEventListener("offline", updateNet);
    document.addEventListener("keydown", (e) => {
      if (e.code === "Space" && !/INPUT|BUTTON|TEXTAREA|A|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); togglePlay(); }
    });
  }

  // ---------- Find Songs ----------
  const FIND_GENRES = {
    "": [],
    "Country": ["country", "country music"],
    "Country Rock": ["country rock", "southern rock"],
    "Trucker": ["trucker", "trucking", "truck", "truckers", "truck driving"],
    "Outlaw": ["outlaw", "outlaw country"],
    "Patriotic": ["patriotic", "patriotism", "american patriotic"],
    "Christmas": ["christmas", "holiday", "xmas"],
    "Family & Fun": ["children", "kids", "family", "comedy", "novelty"],
    "Rock": ["rock", "rock and roll", "classic rock"],
    "Blues": ["blues"],
    "Jazz": ["jazz"],
    "Folk": ["folk", "folk music"],
    "Classical": ["classical", "classical music", "baroque", "orchestra"],
    "Pop": ["pop", "pop music"],
    "Hip-Hop": ["hip hop", "hiphop", "rap"],
    "Electronic": ["electronic", "electronica", "ambient", "techno"],
    "Soul & Gospel": ["soul", "gospel", "r&b"],
    "Reggae": ["reggae"]
  };

  function findNorm(value) {
    return String(value == null ? "" : value).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/['’‘\x60]/g, "").replace(/&/g, " and ")
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  }
  function findText(value) {
    if (Array.isArray(value)) return value.join(", ");
    return value == null ? "" : String(value);
  }
  function findHttps(value) {
    try {
      const u = new URL(String(value || ""));
      if (u.protocol === "http:") u.protocol = "https:";
      return u.protocol === "https:" ? u.href : "";
    } catch (e) { return ""; }
  }
  function findDistance(a, b, limit) {
    if (Math.abs(a.length - b.length) > limit) return limit + 1;
    let prev2 = null;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      let min = i;
      for (let j = 1; j <= b.length; j++) {
        let v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
        row[j] = v;
        if (v < min) min = v;
      }
      if (min > limit) return limit + 1;
      prev2 = prev;
      prev = row;
    }
    return prev[b.length];
  }
  function findTokenScore(q, w, allowPrefix) {
    if (q === w) return 1;
    if (allowPrefix && q.length >= 2 && w.startsWith(q)) return 0.85;
    if (q.length >= 5 && w.length >= 5) {
      // Treat common sung endings such as rollin' and rolling as equivalent.
      if (q + "g" === w || w + "g" === q) return 0.95;
    }
    const allowed = q.length >= 8 ? 2 : q.length >= 4 ? 1 : 0;
    if (allowed && w.length >= 3) {
      if (findDistance(q, w, allowed) <= allowed) return 0.7;
      if (allowPrefix && q.length >= 5 && w.length > q.length && findDistance(q, w.slice(0, q.length), 1) <= 1) return 0.55;
    }
    return 0;
  }

  function findMatch(query, text) {
    const q = findNorm(query);
    const t = findNorm(text);
    const none = { score: 0, line: "" };
    if (!q || !t) return none;
    const qs = q.split(" ");
    const tw = t.split(" ");
    let best = 0, bestStart = -1, bestEnd = -1;
    const cache = new Map();
    const scoreToken = (qi, w) => {
      const allowPrefix = qi === qs.length - 1 || qs.length === 1;
      const key = qi + ":" + w;
      if (!cache.has(key)) cache.set(key, findTokenScore(qs[qi], w, allowPrefix));
      return cache.get(key);
    };

    if (qs.length === 1) {
      for (let i = 0; i < tw.length; i++) {
        let sc = scoreToken(0, tw[i]);
        if (!sc && q.length >= 5 && tw[i].startsWith(q)) sc = 0.8;
        if (sc > best) { best = sc * 150; bestStart = bestEnd = i; }
        if (sc === 1) break;
      }
      if (!best && q.length >= 6 && t.replace(/ /g, "").includes(q)) {
        best = 70;
        bestStart = bestEnd = 0;
      }
    } else {
      const allowedMissing = qs.length >= 4 ? 1 : 0;
      for (let i = 0; i < tw.length; i++) {
        for (let skipFirst = 0; skipFirst <= (allowedMissing ? 1 : 0); skipFirst++) {
          const first = scoreToken(skipFirst, tw[i]);
          if (!first) continue;
          let total = first, pos = i, miss = skipFirst;
          for (let j = skipFirst + 1; j < qs.length; j++) {
            let chosen = -1, chosenScore = 0;
            for (let k = pos + 1; k <= Math.min(tw.length - 1, pos + 2); k++) {
              const sc = scoreToken(j, tw[k]) - (k - pos - 1) * 0.15;
              if (sc > chosenScore) { chosen = k; chosenScore = sc; }
            }
            if (chosen >= 0) { total += chosenScore; pos = chosen; }
            else miss++;
            if (miss > allowedMissing) break;
          }
          if (miss > allowedMissing) continue;
          const sc = (total / qs.length) * 150 - miss * 15;
          if (best < sc) { best = sc; bestStart = i; bestEnd = pos; }
        }
      }
    }

    if (!best) return none;

    // Return only one line, in the original text.
    const segments = String(text || "").split(/\n+/);
    let offset = 0, line = "";
    for (const seg of segments) {
      const n = findNorm(seg);
      if (!n) continue;
      const count = n.split(" ").length;
      if (bestStart >= offset && bestStart < offset + count) {
        line = seg.trim();
        break;
      }
      offset += count;
    }
    return { score: best, line };
  }

  let findIndex = {};
  let findIndexPromise = null;
  let findSeq = 0;
  let findTimer = null;
  let findController = null;
  const findBusy = new Map();
  const archiveMeta = new Map();
  let findState = { query: "", genre: "", danny: [], archive: [], jamendo: [], identified: [] };
  let findReady = false;

  function findEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function findLicense(url) {
    const raw = findText(url).trim();
    let u;
    try { u = new URL(raw); } catch (e) { return null; }
    if (!/(^|\.)creativecommons\.org$/i.test(u.hostname)) return null;
    const path = u.pathname.toLowerCase();
    let m = path.match(/^\/licenses\/(by(?:-nc)?(?:-sa|-nd)?|sampling\+?|nc-sampling\+?)\/([0-9.]+)/);
    if (m) return { label: "CC " + m[1].toUpperCase() + " " + m[2], url: findHttps(raw) };
    m = path.match(/^\/publicdomain\/(zero|mark)\/([0-9.]+)/);
    if (m) return { label: m[1] === "zero" ? "CC0 Public Domain" : "Public Domain", url: findHttps(raw) };
    return null;
  }
  async function findJson(url, signal, timeout) {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    if (signal) {
      if (signal.aborted) ctl.abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    const timer = setTimeout(() => ctl.abort(), timeout || 15000);
    try {
      const res = await fetch(url, { mode: "cors", credentials: "omit", signal: ctl.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", abort);
    }
  }

  function findGenreTerms(genre) { return FIND_GENRES[genre] || []; }
  function findLuceneOr(words) { return words.map((w) => '"' + findNorm(w) + '"').join(" OR "); }
  function findDuration(v) {
    if (v == null) return 0;
    return String(v).split(":").reduce((a, p) => a * 60 + (Number(p) || 0), 0);
  }

  const archiveAdapter = {
    async search(query, genre, signal) {
      const q = findNorm(query);
      const terms = q ? q.split(" ").slice(0, 12) : [];
      const base = [
        "mediatype:audio",
        "licenseurl:*creativecommons.org*",
        "-access-restricted-item:true"
      ];
      if (genre) base.push("subject:(" + findLuceneOr(findGenreTerms(genre)) + ")");

      async function run(extra, rows) {
        const p = new URLSearchParams();
        p.set("q", base.concat(extra ? [extra] : []).join(" AND "));
        for (const f of ["identifier", "title", "creator", "licenseurl", "subject"]) p.append("fl[]", f);
        if (!q) p.set("sort[]", "downloads desc");
        p.set("rows", String(rows || 8));
        p.set("page", "1");
        p.set("output", "json");
        const data = await findJson("https://archive.org/advancedsearch.php?" + p.toString(), signal, 18000);
        if (data.error) throw new Error("Internet Archive search error");
        return (data.response && data.response.docs) || [];
      }
      const field = (name) => name + ":(" + terms.map((t) => t).join(" AND ") + ")";
      let docs = [];
      const subject = terms.length ? field("subject") : "collection:(netlabels OR etree OR opensource_audio)";
      const fallback = terms.length ? "(" + [field("title"), field("creator"), field("description"), field("tags")].join(" OR ") + ")" : "";
      let primaryError = null;
      if (!terms.length) {
        docs = await run(subject, 8);
      } else {
        const [sub, otherResult] = await Promise.allSettled([run(subject, 8), run(fallback, 10)]);
        if (signal && signal.aborted) throw new Error("aborted");
        if (sub.status === "rejected" && otherResult.status === "rejected") throw sub.reason;
        const primary = sub.status === "fulfilled" ? sub.value : [];
        const other = otherResult.status === "fulfilled" ? otherResult.value : [];
        const exact = other.filter((d) => findNorm(findText(d.title) + " " + findText(d.creator)).includes(q));
        docs = exact.slice(0, 4);
        const max = Math.max(primary.length, other.length);
        // Alternate subject matches with title/description matches.
        for (let i = 0; i < max; i++) {
          if (primary[i]) docs.push(primary[i]);
          if (other[i]) docs.push(other[i]);
        }
        // For song titles that are not genre subjects, prioritize direct title matches.
        if (!primary.length) docs = other;
      }

      const seen = new Set();
      docs = docs.filter((d) => {
        if (!d.identifier || seen.has(d.identifier) || !findLicense(d.licenseurl)) return false;
        seen.add(d.identifier);
        return true;
      }).slice(0, 10);

      const groups = await Promise.all(docs.map(async (d) => {
        try {
          let md = archiveMeta.get(d.identifier);
          if (!md) {
            md = await findJson("https://archive.org/metadata/" + encodeURIComponent(d.identifier), signal, 15000);
            archiveMeta.set(d.identifier, md);
          }
          return archiveTracks(d, md, query);
        } catch (e) {
          if (signal && signal.aborted) throw e;
          return [];
        }
      }));
      const out = [];
      for (let n = 0; n < 3; n++) for (const g of groups) if (g[n]) out.push(g[n]);
      return out.slice(0, 18);
    }
  };

  function archiveTracks(doc, md, query) {
    if (!md || md.is_dark || !md.metadata || !Array.isArray(md.files)) return [];
    const m = md.metadata;
    if (String(m["access-restricted-item"] || "").toLowerCase() === "true") return [];
    const collections = [].concat(m.collection || []);
    if (collections.some((c) => /podcast|audio_bookspoetry|librivoxaudio/i.test(String(c)))) return [];
    const license = findLicense(m.licenseurl || doc.licenseurl);
    if (!license) return [];
    const id = doc.identifier;
    const files = md.files;
    const isPrivate = (f) => f.private === true || f.private === "true";
    const mp3s = files.filter((f) => {
      if (!f.name || !/\.mp3$/i.test(f.name) || isPrivate(f)) return false;
      const size = Number(f.size) || 0;
      const dur = findDuration(f.length);
      return size > 0 && size <= 60 * 1024 * 1024 && (!dur || (dur >= 40 && dur <= 15 * 60));
    });
    const byTrack = new Map();
    const quality = (f) => {
      const format = String(f.format || "");
      if (/128/i.test(format)) return 0;
      if (/VBR/i.test(format)) return 1;
      if (/64/i.test(format)) return 3;
      return 2;
    };
    mp3s.sort((a, b) => quality(a) - quality(b));
    for (const f of mp3s) {
      const key = f.original || f.name.replace(/\.mp3$/i, "");
      const stem = key.replace(/\.[^./]+$/, "").toLowerCase();
      if (!byTrack.has(stem)) byTrack.set(stem, f);
    }
    let tracks = [...byTrack.values()];
    const q = findNorm(query);
    tracks.sort((a, b) => (parseInt(a.track, 10) || 999) - (parseInt(b.track, 10) || 999) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    const titleOf = (f) => findText(f.title) || titleFromName(f.name.split("/").pop());
    if (q) {
      const scored = tracks.map((f, i) => ({ f, i, score: findMatch(query, titleOf(f) + " " + findText(f.creator || f.artist)).score }));
      scored.sort((a, b) => b.score - a.score || a.i - b.i);
      tracks = scored.map((x) => x.f);
    }
    const images = files.filter((f) => f.name && /\.(jpe?g|png|webp)$/i.test(f.name) && !isPrivate(f) && !/(spectrogram|waveform|__ia_thumb|spectrum)/i.test(f.name) && !/spectrogram|waveform/i.test(String(f.format || "")));
    const coverFile = images.find((f) => /cover|front|folder|album|art/i.test(f.name)) || images.find((f) => f.source === "original") || images[0];
    const fileUrl = (name) => "https://archive.org/download/" + encodeURIComponent(id) + "/" + name.split("/").map(encodeURIComponent).join("/");
    return tracks.slice(0, 3).map((f) => {
      const stable = f.original || f.name;
      return {
        id: "free-ia-" + id + "-" + stable,
        kind: "free",
        title: titleOf(f),
        artist: findText(f.creator || f.artist || m.creator || doc.creator) || "Unknown artist",
        source: "Internet Archive",
        license: license.label,
        licenseUrl: license.url,
        sourceUrl: "https://archive.org/details/" + encodeURIComponent(id),
        url: fileUrl(f.name),
        cover: coverFile ? fileUrl(coverFile.name) : "",
        bytes: Number(f.size) || 0,
        duration: findDuration(f.length)
      };
    });
  }

  // Jamendo needs a free API client_id. It stays disabled while this is empty.
  const jamendoAdapter = {
    enabled: false,
    clientId: "",
    async search(query, genre, signal) {
      if (!this.enabled || !this.clientId) return [];
      const jamTags = {
        "Country": "country", "Country Rock": "countryrock", "Trucker": "country",
        "Outlaw": "country", "Patriotic": "folk", "Christmas": "christmas",
        "Family & Fun": "children", "Rock": "rock", "Blues": "blues", "Jazz": "jazz",
        "Folk": "folk", "Classical": "classical", "Pop": "pop", "Hip-Hop": "hiphop",
        "Electronic": "electronic", "Soul & Gospel": "soul", "Reggae": "reggae"
      };
      const tag = genre ? (jamTags[genre] || findNorm(genre).replace(/ /g, "")) : "";
      async function request(extra) {
        const p = new URLSearchParams({
          client_id: this.clientId, format: "json", limit: "12",
          audiodownload_allowed: "true", audioformat: "mp32",
          include: "lyrics musicinfo", ...extra
        });
        if (tag) p.set("tags", tag);
        const data = await findJson("https://api.jamendo.com/v3.0/tracks/?" + p.toString(), signal, 15000);
        if (data.headers && data.headers.status && data.headers.status !== "success") throw new Error(data.headers.error_message || "Jamendo error");
        return (data.results || []).filter((t) => t.audiodownload_allowed === true && t.audiodownload);
      }
      const requests = [request(query ? { search: query } : (tag ? {} : { order: "popularity_week" }))];
      const qtag = findNorm(query).replace(/ /g, "");
      if (query && !genre) requests.push(request({ fuzzytags: qtag }));
      else if (genre && !query) requests.push(request({ tags: "", fuzzytags: tag }));
      const settled = await Promise.allSettled(requests.map((p) => p));
      if (settled.every((x) => x.status === "rejected")) throw settled[0].reason;
      const seen = new Set();
      const out = [];
      for (const s of settled) {
        if (s.status !== "fulfilled") continue;
        for (const t of s.value) {
          if (seen.has(String(t.id))) continue;
          seen.add(String(t.id));
          if (genre) {
            const info = t.musicinfo && t.musicinfo.tags ? t.musicinfo.tags : {};
            const all = findNorm([].concat(info.genres || [], info.vartags || [], info.instruments || []).join(" "));
            if (all && !findGenreTerms(genre).some((g) => all.includes(findNorm(g)) || all.replace(/ /g, "").includes(findNorm(g).replace(/ /g, "")))) {
              // The API already filtered by tags; keep the result when tags are synonymous.
            }
          }
          const lic = findLicense(t.license_ccurl);
          if (!lic) continue;
          const lm = t.lyrics && query ? findMatch(query, t.lyrics) : { score: 0, line: "" };
          out.push({
            id: "free-jamendo-" + t.id, kind: "free",
            title: findText(t.name) || "Untitled song",
            artist: findText(t.artist_name) || "Unknown artist",
            source: "Jamendo", license: lic.label, licenseUrl: lic.url,
            sourceUrl: findHttps(t.shareurl), url: findHttps(t.audiodownload),
            cover: findHttps(t.image || t.album_image), bytes: 0,
            duration: Number(t.duration) || 0, lyricLine: lm.score ? lm.line : ""
          });
        }
      }
      return out;
    }
  };

  function findSongKey(title, artist) { return findNorm(title) + "|" + findNorm(artist); }
  function findIsGenre(query) {
    const q = findNorm(query);
    return !!q && Object.keys(FIND_GENRES).some((g) => g && (findNorm(g) === q || findGenreTerms(g).some((t) => findNorm(t) === q)));
  }

  function lineExists(lyrics, query) {
    const q = findNorm(query);
    return String(lyrics || "").split(/\n+/).some((l) => (" " + findNorm(l) + " ").includes(" " + q + " "));
  }
  async function identifySongs(query, signal) {
    if (!findNorm(query) || findIsGenre(query)) return [];
    const get = async (params) => {
      const data = await findJson("https://lrclib.net/api/search?" + new URLSearchParams(params).toString(), signal, 12000);
      if (!Array.isArray(data)) throw new Error("Unexpected LRCLIB response");
      return data;
    };
    let data = await get({ q: query });
    // Support "title - artist" as well as the single general search.
    const parts = query.split(/\s+[-–—]\s+|\s+by\s+/i);
    if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
      try {
        const structured = await get({ track_name: parts[0].trim(), artist_name: parts[1].trim() });
        data = structured.concat(data);
      } catch (e) { if (signal && signal.aborted) throw e; }
    } else if (!data.length) {
      const words = findNorm(query).split(" ");
      if (words.length >= 2 && words.length <= 8) {
        try {
          // Try the end of the query as an artist name.
          data = await get({ track_name: words.slice(0, -1).join(" "), artist_name: words[words.length - 1] });
        } catch (e) { if (signal && signal.aborted) throw e; }
      }
    }
    const seen = new Set();
    const out = [];
    data.forEach((x, i) => {
      const title = findText(x.trackName || x.name).trim();
      const artist = findText(x.artistName).trim();
      if (!title) return;
      const key = findSongKey(title, artist);
      let lyrics = findText(x.plainLyrics);
      if (!lyrics && x.syncedLyrics) lyrics = findText(x.syncedLyrics).replace(/\[\d+:\d+(?:[.:]\d+)?\]/g, "").replace(/<\d+:\d+(?:[.:]\d+)?>/g, "");
      const lyric = lyrics ? findMatch(query, lyrics) : { score: 0, line: "" };
      const titleMatch = findMatch(query, title);
      const artistMatch = findMatch(query, artist);
      const combined = findMatch(query, title + " " + artist);
      let score = Math.max(lyric.score, titleMatch.score + (titleMatch.score ? 10 : 0), artistMatch.score, combined.score);
      if (!combined.score && !lyric.score) score = 0;
      if (lyric.score && lineExists(lyrics, query)) score += 3;
      if (findNorm(title) === findNorm(query) && findNorm(artist) !== findNorm(title)) score += 2;
      if (findNorm(artist).includes(findNorm(title)) || findNorm(title).includes(" - ")) score -= 8;
      if (score && /\b(karaoke|tribute|instrumental)\b/i.test(title + " " + artist) && !/karaoke|tribute|instrumental/i.test(query)) score -= 20;
      // Require a meaningful overlap before displaying a lyric line.
      let line = lyric.line || "";
      if (line && !findMatch(query, line).score) {
        line = "";
        // A snippet can span two lines; show only the line with the most matching words.
        const qs = findNorm(query).split(" ");
        let best = 0;
        for (const l of lyrics.split(/\n+/)) {
          const ws = findNorm(l).split(" ");
          const n = qs.reduce((a, w) => a + (ws.includes(w) ? 1 : 0), 0);
          if (n > best) { best = n; line = l.trim(); }
        }
      }
      if (line.length > 180) line = line.slice(0, 177).trim() + "…";
      const duplicate = out.find((o) => findSongKey(o.title, o.artist) === key);
      const item = { id: "identified-" + x.id, kind: "identified", title, artist, lyricLine: line, score, order: i };
      if (duplicate) {
        if ((item.lyricLine && !duplicate.lyricLine) || (Boolean(item.lyricLine) === Boolean(duplicate.lyricLine) && item.score > duplicate.score)) {
          Object.assign(duplicate, item, { order: duplicate.order });
        }
        return;
      }
      out.push(item);
    });
    return out.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || (Number(!!b.lyricLine) - Number(!!a.lyricLine)) || a.order - b.order).slice(0, 10);
  }

  function findLocal(query, genre) {
    const q = findNorm(query);
    const out = [];
    danny.forEach((s, i) => {
      const meta = findIndex[s.id] || {};
      const genres = meta.genres || [];
      if (genre && !genres.includes(genre)) return;
      if (!q) { out.push({ s, score: 0, i, line: "" }); return; }
      const title = findNorm(s.title);
      const artist = findNorm("DANNYREESE70");
      let score = 0, line = "";
      if (title === q) score = 1000;
      else if (title.startsWith(q)) score = 900;
      else if (title.includes(q)) score = 850;
      const tm = findMatch(query, s.title);
      if (tm.score) score = Math.max(score, 700 + tm.score);
      const am = findMatch(query, "DANNYREESE70 Danny Reese");
      if (am.score && (q.length >= 3)) score = Math.max(score, q === artist ? 680 : 600 + am.score);
      const lm = meta.lyrics ? findMatch(query, meta.lyrics) : { score: 0, line: "" };
      if (lm.score) { score = Math.max(score, 400 + lm.score); line = lm.line; }
      const gm = findMatch(query, genres.join(" ") + " " + (meta.tags || ""));
      if (gm.score) score = Math.max(score, 300 + gm.score);
      if (!score) {
        const cm = findMatch(query, [s.title, "DANNYREESE70", genres.join(" "), meta.tags || ""].join(" "));
        if (cm.score) score = 250 + cm.score;
      }
      if (score) out.push({ s, score: score - (tm.score || title.includes(q) ? 0 : 0), i, line });
    });
    out.sort((a, b) => b.score - a.score || a.i - b.i);
    return out;
  }

  function findLocalRender() {
    const box = $("findDanny");
    box.textContent = "";
    findState.danny = findLocal(findState.query, findState.genre);
    $("findDannyHeading").textContent = "DANNYREESE70" + (findState.danny.length ? " (" + findState.danny.length + ")" : "");
    if (!findState.danny.length) box.appendChild(findEl("li", "find-empty", "No matching DANNYREESE70 songs."));
    for (const x of findState.danny) {
      const s = x.s;
      box.appendChild(findResult({
        id: s.id, kind: "danny", title: s.title, artist: "DANNYREESE70",
        source: "DANNYREESE70", license: "Official free download",
        cover: "img/artist.webp", duration: s.duration,
        lyricLine: x.line && (x.score < 600 || findNorm(x.line).includes(findNorm(findState.query))) ? x.line : ""
      }));
    }
    findRemoteRender();
  }

  function findResult(t) {
    const li = findEl("li", "find-result");
    li.dataset.findId = t.id;
    if (t.cover) {
      const img = findEl("img", "find-cover");
      img.src = t.cover;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.width = 64; img.height = 64;
      img.addEventListener("error", () => img.remove());
      li.appendChild(img);
    }
    const body = findEl("div", "find-body");
    body.appendChild(findEl("div", "find-title", t.title));
    body.appendChild(findEl("div", "find-artist", t.artist));
    if (t.lyricLine) body.appendChild(findEl("div", "find-lyric", "“" + t.lyricLine + "”"));
    if (t.kind === "identified") {
      body.appendChild(findEl("div", "find-unavailable", "Not free to download"));
      const links = findEl("div", "find-links");
      const term = encodeURIComponent(t.title + " " + t.artist);
      for (const [name, href] of [
        ["YouTube", "https://www.youtube.com/results?search_query=" + term],
        ["Spotify", "https://open.spotify.com/search/" + term],
        ["Apple Music", "https://music.apple.com/us/search?term=" + term]
      ]) {
        const a = findEl("a", "mini-btn", name);
        a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer";
        a.setAttribute("aria-label", "Search " + name + " for " + t.title + " by " + t.artist);
        links.appendChild(a);
      }
      body.appendChild(links);
    } else {
      const meta = findEl("div", "find-meta");
      if (t.sourceUrl) {
        const a = findEl("a", "", t.source);
        a.href = t.sourceUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
        meta.appendChild(a);
      } else meta.appendChild(findEl("span", "", t.source));
      meta.appendChild(document.createTextNode(" · "));
      if (t.licenseUrl) {
        const a = findEl("a", "", t.license);
        a.href = t.licenseUrl; a.target = "_blank"; a.rel = "noopener noreferrer license";
        meta.appendChild(a);
      } else meta.appendChild(findEl("span", "", t.license));
      if (t.duration) meta.appendChild(document.createTextNode(" · " + fmt(t.duration)));
      body.appendChild(meta);
      const action = findEl("div", "find-action");
      action.dataset.actionId = t.id;
      action.dataset.kind = t.kind;
      action._track = t;
      body.appendChild(action);
      findPaintAction(action, t);
    }
    li.appendChild(body);
    return li;
  }

  function findIsSaved(t) {
    return t.kind === "danny" ? saved.has(t.id) : imported.some((s) => s.id === t.id);
  }
  function findPaintAction(action, t) {
    const yes = findIsSaved(t);
    const busy = t.kind === "danny" ? saving.has(t.id) : findBusy.has(t.id);
    const state = yes ? "saved" : busy ? "busy:" + (findBusy.get(t.id) || "") : "ready:" + navigator.onLine + ":" + (t.kind === "danny" && downloading);
    if (action.dataset.state === state && action.childNodes.length) return;
    action.dataset.state = state;
    action.textContent = "";
    if (yes) {
      action.appendChild(findEl("span", "saved yes find-downloaded", "✓ Downloaded"));
      return;
    }
    const b = findEl("button", "mini-btn save-btn", busy ? (findBusy.get(t.id) || "Downloading…") : "Download");
    b.type = "button";
    b.dataset.findDownload = t.id;
    b.setAttribute("aria-label", "Download " + t.title);
    b.disabled = busy || !navigator.onLine || (t.kind === "danny" && downloading);
    b.addEventListener("click", () => findDownload(t));
    action.appendChild(b);
  }
  function findSync() {
    if (!findReady) return;
    document.querySelectorAll("#findDialog .find-action").forEach((a) => findPaintAction(a, a._track));
  }

  function findRemoteRender() {
    if (!findReady) return;
    const free = $("findFree");
    free.textContent = "";
    const tracks = findState.archive.concat(findState.jamendo);
    tracks.forEach((t) => free.appendChild(findResult(t)));
    const known = new Set();
    findState.danny.forEach((x) => known.add(findSongKey(x.s.title, "DANNYREESE70")));
    tracks.forEach((t) => known.add(findSongKey(t.title, t.artist)));
    const identified = findState.identified.filter((t) => !known.has(findSongKey(t.title, t.artist)));
    const box = $("findIdentified");
    box.textContent = "";
    identified.forEach((t) => box.appendChild(findResult(t)));
    $("findIdentifiedSection").hidden = !identified.length;
  }

  function findSetStatus(id, text) { const e = $(id); if (e) e.textContent = text || ""; }

  async function findRefreshLocalCatalog() {
    try {
      const [songs, index] = await Promise.all([
        findJson(new URL("songs.json?find=1", location.href).href, null, 10000),
        findJson(new URL("search-index.json?find=1", location.href).href, null, 10000)
      ]);
      if (Array.isArray(songs) && songs.length) {
        const existing = new Set(danny.map((s) => s.id));
        const added = songs.filter((s) => s && s.id && !existing.has(s.id));
        if (added.length) {
          danny.push(...added);
          findSyncLibrary();
          await refreshSaved();
        }
      }
      if (index && typeof index === "object") findIndex = index;
    } catch (e) {
      if (!Object.keys(findIndex).length) {
        try {
          const r = await fetch("search-index.json");
          if (r.ok) findIndex = await r.json();
        } catch (e2) {}
      }
    }
  }

  function findSyncLibrary() {
    const cur = currentSong();
    const oldIds = order.map((i) => view[i] && view[i].id);
    rebuildLibrary();
    if (shuffle && oldIds.length) {
      const m = new Map(view.map((s, i) => [s.id, i]));
      order = oldIds.filter((id) => m.has(id)).map((id) => m.get(id));
      const have = new Set(order);
      view.forEach((s, i) => { if (!have.has(i)) order.push(i); });
      pos = cur ? order.findIndex((i) => view[i].id === cur.id) : -1;
    } else {
      buildOrder(cur ? cur.id : null);
    }
    renderAll();
  }

  async function findSearch() {
    if (!findReady) return;
    clearTimeout(findTimer);
    if (!navigator.onLine) { findNetwork(); return; }
    const query = $("findInput").value.trim().slice(0, 160);
    const genre = $("findGenre").value;
    const seq = ++findSeq;
    if (findController) findController.abort();
    findController = new AbortController();
    const signal = findController.signal;
    findState = { query, genre, danny: [], archive: [], jamendo: [], identified: [] };
    findSetStatus("findDownloadStatus", "");
    findSetStatus("findFreeStatus", "Searching free music…");
    findSetStatus("findIdentifyStatus", "");
    $("findDialog").dataset.searching = "true";
    findLocalRender();

    if (findIndexPromise) {
      findIndexPromise.then(() => {
        if (seq === findSeq) findLocalRender();
      });
    }
    // If the user entered only a genre, apply it as a genre browse.
    let remoteQuery = query;
    let remoteGenre = genre;
    if (query && !genre && findIsGenre(query)) {
      const q = findNorm(query);
      remoteGenre = Object.keys(FIND_GENRES).find((g) => g && (findNorm(g) === q || findGenreTerms(g).some((t) => findNorm(t) === q))) || "";
      if (remoteGenre) remoteQuery = "";
    }
    if (findNorm(query) === "dannyreese70") {
      remoteQuery = "";
      // Searching Danny's artist name shows his pinned songs; still show some free music below.
    }

    const tasks = [];
    tasks.push(archiveAdapter.search(remoteQuery, remoteGenre, signal).then((r) => {
      if (seq !== findSeq) return;
      findState.archive = r;
      findSetStatus("findFreeStatus", r.length || findState.jamendo.length ? "" : "No free downloadable tracks found. Try another search or genre.");
      findRemoteRender();
    }).catch(() => {
      if (seq !== findSeq || signal.aborted) return;
      findSetStatus("findFreeStatus", "Internet Archive is unavailable right now. Try searching again.");
      findRemoteRender();
    }));
    if (jamendoAdapter.enabled && jamendoAdapter.clientId) {
      tasks.push(jamendoAdapter.search(remoteQuery, remoteGenre, signal).then((r) => {
        if (seq !== findSeq) return;
        findState.jamendo = r;
        if (r.length) findSetStatus("findFreeStatus", "");
        findRemoteRender();
      }).catch(() => {}));
    }
    // Genre browsing uses only legally free sources.
    if (query && !genre && !findIsGenre(query)) {
      tasks.push(identifySongs(query, signal).then((r) => {
        if (seq !== findSeq) return;
        findState.identified = r;
        findRemoteRender();
      }).catch(() => {
        if (seq !== findSeq || signal.aborted) return;
        findSetStatus("findIdentifyStatus", "Song identification is unavailable right now. Free music search still works.");
      }));
    }
    await Promise.allSettled(tasks);
    if (seq === findSeq) $("findDialog").dataset.searching = "false";
  }

  async function findDownload(t) {
    if (!navigator.onLine) { findSetStatus("findDownloadStatus", "Connect to the internet to search."); return; }
    if (findIsSaved(t) || findBusy.has(t.id)) return;
    findSetStatus("findDownloadStatus", "");
    if (t.kind === "danny") {
      const s = danny.find((x) => x.id === t.id);
      if (!s) return;
      if (downloading) { findSetStatus("findDownloadStatus", "Download All is running. This song will be saved with the rest."); return; }
      const p = saveOne(s);
      findSync();
      await p;
      findSetStatus("findDownloadStatus", saved.has(s.id) ? '"' + s.title + '" is downloaded and plays offline from your Songs library.' : 'Could not download "' + s.title + '". Try again.');
      findSync();
      return;
    }
    if (t.kind !== "free" || !t.licenseUrl || !findLicense(t.licenseUrl)) return;
    findBusy.set(t.id, "Downloading…");
    findSync();
    requestPersist();
    try {
      const res = await fetch(t.url, { mode: "cors", credentials: "omit" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const type = (res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      if (type && !type.startsWith("audio/") && type !== "application/octet-stream" && type !== "application/ogg") throw new Error("Not an audio file");
      const limit = 60 * 1024 * 1024;
      if (Number(res.headers.get("Content-Length")) > limit) throw new Error("This file is too large");
      let blob;
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          got += value.byteLength;
          if (got > limit) { await reader.cancel(); throw new Error("This file is too large"); }
          chunks.push(value);
          const progress = t.bytes ? Math.min(99, Math.round(got / t.bytes * 100)) : 0;
          if (progress) {
            findBusy.set(t.id, "Downloading… " + progress + "%");
            findSync();
          }
        }
        blob = new Blob(chunks, { type: type.startsWith("audio/") ? type : "audio/mpeg" });
      } else {
        blob = await res.blob();
      }
      if (!blob.size) throw new Error("Empty audio file");
      let duration = t.duration || await probeDuration(blob);
      const rec = {
        id: t.id, kind: "imported", title: t.title, artist: t.artist,
        blob, bytes: blob.size, duration: Math.round(duration * 10) / 10,
        type: blob.type, source: t.source, sourceUrl: t.sourceUrl,
        downloadUrl: t.url, license: t.license, licenseUrl: t.licenseUrl,
        cover: t.cover || "", fileName: t.title + ".mp3", added: Date.now()
      };
      await idbPut("songs", rec);
      imported = imported.filter((s) => s.id !== rec.id);
      imported.push(rec);
      findBusy.delete(t.id);
      findSyncLibrary();
      findSetStatus("findDownloadStatus", '"' + t.title + '" is downloaded and plays offline from your Songs library.');
    } catch (e) {
      findBusy.delete(t.id);
      const quota = e && (e.name === "QuotaExceededError" || /quota/i.test(e.message || ""));
      findSetStatus("findDownloadStatus", quota
        ? "Not enough storage on this device. Remove a saved song and try again."
        : 'Could not download "' + t.title + '". The source may be unavailable or may not allow downloads. Try another song.');
    } finally {
      findBusy.delete(t.id);
      findSync();
    }
  }

  function findNetwork() {
    if (!findReady) return;
    const off = !navigator.onLine;
    $("findSongsBtn").disabled = off;
    $("findSongsBtn").classList.toggle("is-offline", off);
    $("findOffline").hidden = !off;
    $("findDialogOffline").hidden = !off;
    $("findInput").disabled = off;
    $("findGenre").disabled = off;
    $("findSubmit").disabled = off;
    if (off) {
      clearTimeout(findTimer);
      findSeq++;
      if (findController) findController.abort();
      $("findDialog").dataset.searching = "false";
      if ($("findFreeStatus").textContent === "Searching free music…") findSetStatus("findFreeStatus", "");
    }
    findSync();
  }

  function setupFindSongs() {
    const sel = $("findGenre");
    for (const g of Object.keys(FIND_GENRES)) {
      const o = findEl("option", "", g || "All genres");
      o.value = g;
      sel.appendChild(o);
    }
    findReady = true;
    const dialog = $("findDialog");
    $("findSongsBtn").addEventListener("click", () => {
      if (!navigator.onLine) { findNetwork(); return; }
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      findIndexPromise = findRefreshLocalCatalog();
      findIndexPromise.then(() => { findSync(); });
      findSearch();
    });
    $("findClose").addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", () => {});
    dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
    $("findForm").addEventListener("submit", (e) => { e.preventDefault(); findSearch(); });
    $("findInput").addEventListener("input", () => {
      clearTimeout(findTimer);
      findState.query = $("findInput").value.trim().slice(0, 160);
      findLocalRender();
      findTimer = setTimeout(findSearch, 850);
    });
    sel.addEventListener("change", findSearch);
    window.addEventListener("online", () => {
      if (dialog.open) findSearch();
    });
    findNetwork();
    // Cache the local index through the service worker on future visits; load it now so it is ready.
    fetch("search-index.json").then((r) => r.ok ? r.json() : {}).then((d) => {
      if (!Object.keys(findIndex).length) findIndex = d || {};
    }).catch(() => {});
  }

  async function init() {
    bind();
    setupMediaSession();
    setupInstall();
    setupShare();
    setupAddSongs();
    updateNet();
    try {
      const res = await fetch("songs.json");
      danny = await res.json();
    } catch (e) {
      listEl.innerHTML = "<li class=\"song\">Song list could not load. Reconnect once to load the player.</li>";
      return;
    }
    try {
      imported = await idbAll("songs");
      playlists = await idbAll("playlists");
      imported.sort((a, b) => (a.added || 0) - (b.added || 0));
      playlists.sort((a, b) => (a.created || 0) - (b.created || 0));
    } catch (e) {
      imported = []; playlists = [];
    }
    rebuildLibrary();
    buildOrder(null);
    setupFindSongs();
    renderAll();
    await registerSW();
    await refreshSaved();
    try { if (navigator.storage && navigator.storage.persisted && (await navigator.storage.persisted())) $("persistNote").textContent = "Storage is persistent: the browser will keep saved songs unless you remove them."; } catch (e) {}
    window.__dr70 = {
      get songs() { return view; }, get library() { return library; }, get imported() { return imported; }, get playlists() { return playlists; },
      get saved() { return [...saved]; }, audio, state: () => ({ pos, shuffle, repeat, order: order.slice(), viewPlaylistId })
    };
  }

  init();
})();
