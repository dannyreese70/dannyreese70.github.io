(() => {
  "use strict";
  const AUDIO_CACHE = "dr70-offline-music-audio-v1";
  const $ = (id) => document.getElementById(id);
  const audio = $("audio");
  const listEl = $("songList");

  let songs = [];
  let order = [];          // playback order (indices into songs)
  let pos = -1;            // position within order
  let shuffle = false;
  let repeat = "off";      // off | all | one
  let saved = new Set();
  let downloading = false;
  let deferredInstall = null;
  let seeking = false;

  const fmt = (s) => {
    if (!isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  };
  const mb = (b) => (b / 1048576).toFixed(1) + " MB";
  const abs = (p) => new URL(p, location.href).href;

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

  // ---------- offline cache ----------
  async function refreshSaved() {
    saved = new Set();
    if (!("caches" in window)) { renderSaved(); return; }
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    const urls = new Set(keys.map((r) => new URL(r.url).pathname));
    songs.forEach((s) => { if (urls.has(new URL(abs(s.src)).pathname)) saved.add(s.id); });
    renderSaved();
  }

  function renderSaved() {
    songs.forEach((s) => {
      const el = document.querySelector('[data-saved="' + s.id + '"]');
      if (!el) return;
      const yes = saved.has(s.id);
      el.textContent = yes ? "✓ Saved offline" : "Not saved";
      el.classList.toggle("yes", yes);
    });
    $("savedCount").textContent = saved.size + " of " + songs.length + " saved";
    if (!downloading) {
      const pct = songs.length ? Math.round((saved.size / songs.length) * 100) : 0;
      setProgress(pct);
      const bytes = songs.filter((s) => saved.has(s.id)).reduce((a, s) => a + s.bytes, 0);
      if (saved.size === songs.length && songs.length) {
        $("progressText").textContent = "All " + songs.length + " songs are saved offline (" + mb(bytes) + "). They play with no internet.";
        $("downloadAllBtn").textContent = "All songs saved offline";
      } else {
        $("downloadAllBtn").textContent = saved.size ? "Download the rest for offline" : "Download all for offline";
        if (saved.size) $("progressText").textContent = saved.size + " songs saved offline (" + mb(bytes) + ").";
      }
      $("downloadAllBtn").disabled = songs.length > 0 && saved.size === songs.length;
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
      const blob = new Blob(chunks, { type: res.headers.get("Content-Type") || "audio/mpeg" });
      await cache.put(url, new Response(blob, { status: 200, headers: { "Content-Type": "audio/mpeg", "Content-Length": String(blob.size) } }));
    } else {
      await cache.put(url, res);
    }
    return true;
  }

  async function downloadAll() {
    if (downloading || !("caches" in window)) return;
    downloading = true;
    const btn = $("downloadAllBtn");
    btn.disabled = true;
    btn.textContent = "Downloading…";
    const cache = await caches.open(AUDIO_CACHE);
    const total = songs.reduce((a, s) => a + s.bytes, 0);
    let done = songs.filter((s) => saved.has(s.id)).reduce((a, s) => a + s.bytes, 0);
    let failed = 0;
    for (let i = 0; i < songs.length; i++) {
      const s = songs[i];
      if (saved.has(s.id)) continue;
      $("progressText").textContent = "Downloading " + (i + 1) + " of " + songs.length + ": " + s.title + " (" + mb(done) + " of " + mb(total) + ")";
      try {
        let got = 0;
        await cacheSong(cache, s, (n) => { got += n; setProgress(Math.min(100, Math.round(((done + got) / total) * 100))); });
        done += s.bytes;
        saved.add(s.id);
        renderSavedRow(s);
      } catch (e) {
        failed++;
      }
      setProgress(Math.min(100, Math.round((done / total) * 100)));
    }
    downloading = false;
    await refreshSaved();
    if (failed) {
      $("progressText").textContent = failed + " song" + (failed > 1 ? "s" : "") + " could not be downloaded. Check your connection and tap Download again.";
      btn.disabled = false;
    }
  }

  function renderSavedRow(s) {
    const el = document.querySelector('[data-saved="' + s.id + '"]');
    if (el) { el.textContent = "✓ Saved offline"; el.classList.add("yes"); }
    $("savedCount").textContent = saved.size + " of " + songs.length + " saved";
  }

  async function removeAll() {
    if (downloading || !("caches" in window)) return;
    await caches.delete(AUDIO_CACHE);
    await refreshSaved();
    $("progressText").textContent = "Offline songs removed from this device. Tap Download all for offline to save them again.";
  }

  // ---------- playlist ----------
  function buildOrder(keepSongIdx) {
    const idx = songs.map((_, i) => i);
    if (shuffle) {
      for (let i = idx.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [idx[i], idx[j]] = [idx[j], idx[i]];
      }
      if (keepSongIdx != null) {
        const k = idx.indexOf(keepSongIdx);
        idx.splice(k, 1);
        idx.unshift(keepSongIdx);
      }
    }
    order = idx;
    pos = keepSongIdx != null ? order.indexOf(keepSongIdx) : -1;
  }

  const currentSong = () => (pos >= 0 && pos < order.length ? songs[order[pos]] : null);

  function renderList() {
    listEl.innerHTML = "";
    songs.forEach((s, i) => {
      const li = document.createElement("li");
      li.className = "song";
      li.dataset.index = String(i);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "song-btn";
      b.setAttribute("aria-label", "Play " + s.title);
      b.innerHTML = '<span class="song-num">' + (i + 1) + '</span><span class="song-title"></span><span class="song-dur">' + fmt(s.duration) + "</span>";
      b.querySelector(".song-title").textContent = s.title;
      b.addEventListener("click", () => playSongIndex(i));
      const sv = document.createElement("span");
      sv.className = "saved";
      sv.dataset.saved = s.id;
      sv.textContent = "Not saved";
      li.append(b, sv);
      listEl.appendChild(li);
    });
    $("songCount").textContent = "(" + songs.length + " songs)";
  }

  function markCurrent() {
    const cur = currentSong();
    document.querySelectorAll(".song").forEach((li) => {
      li.classList.toggle("current", !!cur && songs[Number(li.dataset.index)].id === cur.id);
    });
  }

  function loadSong(song, autoplay) {
    audio.src = song.src;
    $("nowTitle").textContent = song.title;
    $("seekBar").value = "0";
    $("curTime").textContent = "0:00";
    $("durTime").textContent = fmt(song.duration);
    markCurrent();
    setMediaSession(song);
    if (autoplay) {
      const p = audio.play();
      if (p && p.catch) p.catch(() => {});
    }
  }

  function playSongIndex(i) {
    if (shuffle) buildOrder(i); else pos = order.indexOf(i);
    const s = currentSong();
    if (s) loadSong(s, true);
  }

  function next(auto) {
    if (!songs.length) return;
    if (pos < 0) { pos = 0; loadSong(currentSong(), true); return; }
    if (pos + 1 < order.length) pos++;
    else if (repeat === "all" || !auto) pos = 0;
    else { audio.pause(); audio.currentTime = 0; return; }
    loadSong(currentSong(), true);
  }

  function prev() {
    if (!songs.length) return;
    if (pos < 0) { pos = 0; loadSong(currentSong(), true); return; }
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    pos = pos - 1 >= 0 ? pos - 1 : order.length - 1;
    loadSong(currentSong(), true);
  }

  function togglePlay() {
    if (!songs.length) return;
    if (pos < 0) { pos = 0; loadSong(currentSong(), true); return; }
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
      artist: "DANNYREESE70",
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

  // ---------- install ----------
  function setupInstall() {
    const btn = $("installBtn");
    const hint = $("installHint");
    const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
    if (standalone) return;
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstall = e;
      btn.hidden = false;
    });
    btn.addEventListener("click", async () => {
      if (deferredInstall) {
        deferredInstall.prompt();
        try { await deferredInstall.userChoice; } catch (e) {}
        deferredInstall = null;
        btn.hidden = true;
      } else {
        hint.hidden = false;
      }
    });
    window.addEventListener("appinstalled", () => { btn.hidden = true; deferredInstall = null; });
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIOS) {
      btn.hidden = false;
      hint.hidden = false;
      hint.textContent = "To install on iPhone or iPad: tap Share, then \"Add to Home Screen\".";
      btn.addEventListener("click", () => { hint.hidden = false; });
    } else {
      // Show the button; if the browser has no install prompt, explain the menu option.
      btn.hidden = false;
      hint.textContent = "To install: open your browser menu and choose \"Install app\" or \"Add to Home screen\".";
    }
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
      buildOrder(cur ? songs.indexOf(cur) : null);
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
      if (s && !navigator.onLine && !saved.has(s.id)) {
        $("nowTitle").textContent = s.title + " (not saved offline)";
      }
    });
    $("downloadAllBtn").addEventListener("click", downloadAll);
    $("removeAllBtn").addEventListener("click", removeAll);
    window.addEventListener("online", updateNet);
    window.addEventListener("offline", updateNet);
    document.addEventListener("keydown", (e) => {
      if (e.code === "Space" && !/INPUT|BUTTON|TEXTAREA|A/.test(document.activeElement.tagName)) { e.preventDefault(); togglePlay(); }
    });
  }

  async function init() {
    bind();
    setupMediaSession();
    setupInstall();
    updateNet();
    try {
      const res = await fetch("songs.json");
      songs = await res.json();
    } catch (e) {
      listEl.innerHTML = "<li class=\"song\">Song list could not load. Reconnect once to load the player.</li>";
      return;
    }
    buildOrder(null);
    renderList();
    await registerSW();
    await refreshSaved();
    window.__dr70 = { get songs() { return songs; }, get saved() { return [...saved]; }, audio, state: () => ({ pos, shuffle, repeat, order: order.slice() }) };
  }

  init();
})();
