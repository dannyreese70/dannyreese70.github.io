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
      const b = document.createElement("button");
      b.type = "button";
      b.className = "song-btn";
      b.setAttribute("aria-label", "Play " + s.title);
      b.innerHTML = '<span class="song-num">' + (i + 1) + '</span><span class="song-text"><span class="song-title"></span><span class="song-artist"></span></span><span class="song-dur">' + (s.duration ? fmt(s.duration) : "") + "</span>";
      b.querySelector(".song-title").textContent = s.title;
      b.querySelector(".song-artist").textContent = isImported(s) ? (s.artist || "Unknown artist") + " · My song" : "DANNYREESE70";
      b.addEventListener("click", () => playSongId(s.id));
      main.appendChild(b);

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
