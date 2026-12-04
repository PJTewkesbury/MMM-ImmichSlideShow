Module.register("MMM-ImmichSlideShow", {
  defaults: {
    immichUrl: "http://your-immich-server:2283",
    apiKey: "your-api-key-here",
    albums: [], // Array of album names to display
    updateInterval: 3000, // Time between image changes (ms)
    transitionSpeed: 1000, // Crossfade duration (ms)
    transition: "fade", // fade, slideLeft, slideRight, slideUp, slideDown, zoom
    showImageInfo: true,
    showFileName: false,
    showCamera: false,
    showDate: true,
    showLocation: true,
    showImageRating: true,
    imageWidth: "100%",
    imageHeight: "auto",
    maxWidth: "1200px",
    maxHeight: "800px",
    refreshInterval: 60 * 60 * 1000, // 1 hour
    // --- Diagnostics (blank-image investigation) ---
    diagEnabled: true,           // master switch for blank detection + UI
    diagBlankSample: true,       // sample pixels after each swap to detect "painted blank"
    diagBlankSpanThreshold: 2,   // if max-min luminance across the 16x16 sample is below this, mark blank
    diagMaxFailures: 25,         // ring-buffer size for the failure log shown in the overlay
  },

  updateClockDom: function () {
    // Scope search to this module's container
    const digitalWrapper = document.querySelector("#" + this.identifier + " .immich-digital");
    if (digitalWrapper) {
      const dateWrapper = digitalWrapper.querySelector(".date");
      const hoursWrapper = digitalWrapper.querySelector(".clock-hour-digital");
      const minutesWrapper = digitalWrapper.querySelector(".clock-minute-digital");
      const secondsWrapper = digitalWrapper.querySelector(".clock-second-digital");

      const now = moment();
      if (dateWrapper) dateWrapper.innerHTML = now.format("dddd, LL");
      if (hoursWrapper) hoursWrapper.innerHTML = now.format("HH");
      if (minutesWrapper) minutesWrapper.innerHTML = now.format("mm");
      if (secondsWrapper) secondsWrapper.innerHTML = now.format("ss");
    } else {
      // If DOM isn't ready, updateDom will create it
      this.updateDom();
    }
  },

  start: function () {
    Log.info("Starting module: " + this.name);
    this.albumData = [];
    this.allImages = [];
    this.currentImageIndex = 0;
    this.activeLayer = 1;
    this.loaded = false;
    this.error = null;
    this.swapInProgress = false;

    // --- Diagnostics state ---
    // Survives DOM rebuilds (which only happen on initial load / hourly refresh).
    this.diag = {
      swapAttempts: 0,
      successfulPaints: 0,
      failures: [],              // newest-first ring buffer
      failuresByReason: {},      // reason -> count
      overlayVisible: false,
      lastBlank: null,
    };

    this.fetchAlbumData();
    this.scheduleUpdate();

    // Schedule periodic refresh
    setInterval(() => {
      this.fetchAlbumData();
    }, this.config.refreshInterval);

    this.startClock();
  },

  startClock() {
    // Schedule update interval.
    this.second = moment().second();
    this.minute = moment().minute();

    // Calculate how many ms should pass until next update depending on if seconds is displayed or not
    const delayCalculator = (reducedSeconds) => {
      const EXTRA_DELAY = 50; // Deliberate imperceptible delay to prevent off-by-one timekeeping errors
      return 1000 - moment().milliseconds() + EXTRA_DELAY;
    };

    // A recursive timeout function instead of interval to avoid drifting
    const notificationTimer = () => {
      this.updateClockDom();

      if (this.config.sendNotifications) {
        // If seconds is displayed CLOCK_SECOND-notification should be sent (but not when CLOCK_MINUTE-notification is sent)
        if (this.config.displaySeconds) {
          this.second = moment().second();
          if (this.second !== 0) {
            this.sendNotification("CLOCK_SECOND", this.second);
            setTimeout(notificationTimer, delayCalculator(0));
            return;
          }
        }

        // If minute changed or seconds isn't displayed send CLOCK_MINUTE-notification
        this.minute = moment().minute();
        this.sendNotification("CLOCK_MINUTE", this.minute);
      }

      setTimeout(notificationTimer, delayCalculator(0));
    };

    // Set the initial timeout with the amount of seconds elapsed as
    // reducedSeconds, so it will trigger when the minute changes
    setTimeout(notificationTimer, delayCalculator(this.second));

    // Set locale.
    moment.locale(config.language);
  },

  getDom: function () {
    const wrapper = document.createElement("div");
    wrapper.className = "immich-slideshow-wrapper";

    if (this.error) {
      wrapper.innerHTML = `<div class="error">Error: ${this.error}</div>`;
      return wrapper;
    }

    if (!this.loaded) {
      wrapper.innerHTML = '<div class="loading">Loading images...</div>';
      return wrapper;
    }

    if (this.allImages.length === 0) {
      wrapper.innerHTML = '<div class="no-images">No images found in albums</div>';
      return wrapper;
    }

    // Clamp index in case the image list shrank on refresh
    if (this.currentImageIndex >= this.allImages.length) {
      this.currentImageIndex = 0;
    }

    const container = document.createElement("div");
    container.className = "image-container";

    // Two persistent stacked <img> layers for crossfading. We only ever mutate
    // these two elements; the DOM is never rebuilt for an image change.
    // Layer 2 is primed with the NEXT image so the first swap is a class toggle.
    const nextIndex = (this.currentImageIndex + 1) % this.allImages.length;
    const layer1 = this.buildLayer(1, this.allImages[this.currentImageIndex]);
    layer1.classList.add("active");
    const layer2 = this.buildLayer(2, this.allImages[nextIndex]);
    this.activeLayer = 1;

    container.appendChild(layer1);
    container.appendChild(layer2);

    // Single info overlay, reused across swaps
    const info = document.createElement("div");
    info.id = this.identifier + "-info";
    info.className = "image-info";
    container.appendChild(info);
    this.renderInfo(info, this.allImages[this.currentImageIndex]);

    // --- Diagnostic UI ---
    if (this.config.diagEnabled) {
      container.appendChild(this.buildDiagBadge());
      container.appendChild(this.buildDiagOverlay());
      // Tap/click anywhere in the image area toggles the diagnostic overlay.
      container.addEventListener("click", (ev) => {
        // Ignore clicks on the overlay itself so you can read + scroll it.
        const overlay = document.getElementById(this.identifier + "-diag-overlay");
        if (overlay && overlay.contains(ev.target) && overlay.style.display !== "none") return;
        this.toggleDiagOverlay();
      });
    }

    wrapper.appendChild(container);

    // Digital clock overlay
    wrapper.appendChild(this.buildClock());

    return wrapper;
  },

  buildLayer: function (id, image) {
    const img = document.createElement("img");
    img.id = "immich-layer-" + id;
    img.className = "immich-image-layer";
    // Set the crossfade duration from config (0/near-0 = hard cut, still gapless)
    img.style.transitionDuration = this.config.transitionSpeed + "ms";
    // NOTE: we deliberately do NOT set img.crossOrigin here. On WPEWebKit on
    // this Pi, flipping <img> into CORS mode caused a storm of img-onerror /
    // decode-rejected failures (apparent cache-partition confusion between
    // credentialled and anonymous responses), even though Immich serves the
    // right CORS headers to curl. The pixel-sample diagnostic instead uses
    // a separate fetch() so it never touches the live layer.
    img.addEventListener("error", (ev) => {
      // image refers to whatever was requested when the listener was set,
      // but by swap time the layer may hold a different URL. Report both.
      const currentUrl = img.src;
      this.recordFailure("img-onerror", image, { attemptedUrl: currentUrl });
      img.dataset.blankStatus = "failed";
    });
    if (image) {
      img.src = image.url;
      img.alt = image.originalFileName || "Immich Image";
      img.classList.add(this.isPortraitImage(image) ? "portrait" : "landscape");
      img.dataset.loadedUrl = image.url;
    }
    return img;
  },

  buildClock: function () {
    const digitalWrapper = document.createElement("div");
    digitalWrapper.className = "immich-digital";

    const dateWrapper = document.createElement("div");
    const timeWrapper = document.createElement("div");
    const hoursWrapper = document.createElement("span");
    const minutesWrapper = document.createElement("span");
    const secondsWrapper = document.createElement("sup");

    dateWrapper.className = "date bright large";
    timeWrapper.className = "time bright large light";
    hoursWrapper.className = "clock-hour-digital";
    minutesWrapper.className = "clock-minute-digital";
    secondsWrapper.className = "clock-second-digital dimmed";

    const now = moment();
    dateWrapper.innerHTML = now.format("dddd, LL");
    digitalWrapper.appendChild(dateWrapper);

    hoursWrapper.innerHTML = now.format("HH");
    minutesWrapper.innerHTML = now.format("mm");

    timeWrapper.appendChild(hoursWrapper);
    timeWrapper.innerHTML += ":";
    timeWrapper.appendChild(minutesWrapper);
    secondsWrapper.innerHTML = now.format("ss");
    timeWrapper.appendChild(secondsWrapper);
    digitalWrapper.appendChild(timeWrapper);

    return digitalWrapper;
  },

  renderInfo: function (info, image) {
    if (!info) return;
    if (!this.config.showImageInfo) {
      info.style.display = "none";
      return;
    }

    const parts = [];
    const exif = image.exifInfo || {};

    if (this.config.showFileName && image.originalFileName) {
      parts.push(image.originalFileName);
    }
    if (this.config.showCamera && (exif.make || exif.model)) {
      const camera = `${exif.make || ""} ${exif.model || ""}`.trim();
      if (camera) parts.push(camera);
    }
    if (this.config.showDate && exif.dateTimeOriginal) {
      const date = new Date(exif.dateTimeOriginal);
      const day = date.getDate();
      const month = date.toLocaleString("default", { month: "short" });
      const year = date.getFullYear();
      parts.push(`${day} ${month} ${year}`);
    }
    if (this.config.showLocation && image.location) {
      parts.push(image.location);
    }
    if (this.config.showImageRating && exif.rating && exif.rating > 0) {
      parts.push('<i class="fa fa-star"></i>'.repeat(exif.rating));
    }

    if (parts.length > 0) {
      info.innerHTML = parts.join(" • ");
      info.style.display = "";
    } else {
      info.innerHTML = "";
      info.style.display = "none";
    }
  },

  getScripts() {
    return ["moment.js", "moment-timezone.js", "suncalc.js"];
  },

  getStyles: function () {
    return ["MMM-ImmichSlideShow.css"];
  },

  scheduleUpdate: function () {
    setInterval(() => {
      this.nextImage();
    }, this.config.updateInterval);
  },

  // Load image `index` directly into the inactive DOM layer so it decodes now
  // and the next crossfade is a pure class toggle.
  primeInactiveLayer: function (index) {
    const image = this.allImages[index];
    if (!image) return;
    const inactiveLayerId = this.activeLayer === 1 ? 2 : 1;
    const inactiveLayer = document.getElementById("immich-layer-" + inactiveLayerId);
    if (!inactiveLayer) return;
    if (inactiveLayer.dataset.loadedUrl === image.url) return;
    inactiveLayer.src = image.url;
    inactiveLayer.alt = image.originalFileName || "Immich Image";
    inactiveLayer.className = "immich-image-layer " + (this.isPortraitImage(image) ? "portrait" : "landscape");
    inactiveLayer.dataset.loadedUrl = image.url;
    delete inactiveLayer.dataset.blankStatus;
  },

  nextImage: async function () {
    if (this.allImages.length < 2 || this.swapInProgress) return;

    this.swapInProgress = true;
    const nextIndex = (this.currentImageIndex + 1) % this.allImages.length;

    // The inactive layer already holds the next image (primed at previous swap
    // or in getDom). Swap immediately — the crossfade is instant.
    await this.swapTo(nextIndex);

    // Prime the *now* inactive layer with the following image so it decodes
    // during this display interval.
    setTimeout(() => this.primeInactiveLayer((nextIndex + 1) % this.allImages.length), this.config.transitionSpeed + 100);

    this.swapInProgress = false;
  },

  swapTo: async function (index) {
    const image = this.allImages[index];
    const inactiveLayerId = this.activeLayer === 1 ? 2 : 1;
    const activeLayer = document.getElementById("immich-layer-" + this.activeLayer);
    const inactiveLayer = document.getElementById("immich-layer-" + inactiveLayerId);

    if (!activeLayer || !inactiveLayer) {
      // DOM not built yet (e.g. still on loading screen) - fall back once
      this.currentImageIndex = index;
      this.updateDom();
      return;
    }

    this.diag.swapAttempts++;

    // Safety net: if the inactive layer wasn't primed with this image (e.g.
    // first swap after an image-list refresh), set it now.
    if (inactiveLayer.dataset.loadedUrl !== image.url) {
      inactiveLayer.src = image.url;
      inactiveLayer.alt = image.originalFileName || "Immich Image";
      inactiveLayer.className = "immich-image-layer " + (this.isPortraitImage(image) ? "portrait" : "landscape");
      inactiveLayer.dataset.loadedUrl = image.url;
      delete inactiveLayer.dataset.blankStatus;
    }

    // Wait for the incoming image to be fully decoded before crossfading, so
    // its layer is never revealed while still blank/half-loaded.
    try {
      await inactiveLayer.decode();
    } catch (e) {
      this.recordFailure("decode-rejected", image, { err: String(e && e.message || e) });
      this.currentImageIndex = index;
      return;
    }
    if (!inactiveLayer.naturalWidth) {
      this.recordFailure("zero-natural", image, { w: inactiveLayer.naturalWidth, h: inactiveLayer.naturalHeight });
      inactiveLayer.dataset.loadedUrl = "";
      this.currentImageIndex = index;
      return;
    }

    const MAX_TEX = 2000;
    if (inactiveLayer.naturalWidth > MAX_TEX || inactiveLayer.naturalHeight > MAX_TEX) {
      try {
        const resp = await fetch(this.proxyUrl(image.url), { cache: "force-cache" });
        const blob0 = await resp.blob();
        const longEdge = Math.max(inactiveLayer.naturalWidth, inactiveLayer.naturalHeight);
        const scale = MAX_TEX / longEdge;
        const opts = inactiveLayer.naturalWidth >= inactiveLayer.naturalHeight
          ? { resizeWidth: Math.round(inactiveLayer.naturalWidth * scale), resizeQuality: "high" }
          : { resizeHeight: Math.round(inactiveLayer.naturalHeight * scale), resizeQuality: "high" };
        const bmp = await createImageBitmap(blob0, opts);
        const cv = document.createElement("canvas");
        cv.width = bmp.width; cv.height = bmp.height;
        cv.getContext("2d").drawImage(bmp, 0, 0);
        bmp.close && bmp.close();
        const blob = await new Promise(r => cv.toBlob(r, "image/jpeg", 0.9));
        if (inactiveLayer.dataset.blobUrl) URL.revokeObjectURL(inactiveLayer.dataset.blobUrl);
        const blobUrl = URL.createObjectURL(blob);
        inactiveLayer.dataset.blobUrl = blobUrl;
        inactiveLayer.src = blobUrl;
        await inactiveLayer.decode();
      } catch (e) {
        this.recordFailure("downscale-failed", image, { err: String(e && e.message || e) });
        this.currentImageIndex = index;
        return;
      }
    }

    // Update the caption for the incoming image
    const info = document.getElementById(this.identifier + "-info");
    this.renderInfo(info, image);

    // Crossfade: reveal the incoming layer, hide the outgoing one
    await new Promise(r => requestAnimationFrame(r));
    inactiveLayer.classList.add("active");
    activeLayer.classList.remove("active");

    this.activeLayer = inactiveLayerId;
    this.currentImageIndex = index;

    // Diagnostic: after the crossfade finishes, sample the now-active layer to
    // confirm it is actually painting pixels. This catches the failure mode
    // where decode() resolved + naturalWidth is non-zero but the GPU paints
    // nothing (texture lost under memory pressure, downscale produced a blank
    // blob, etc) - ie. the "blank image, overlays still visible" symptom.
    if (this.config.diagEnabled && this.config.diagBlankSample) {
      const delay = Math.max(this.config.transitionSpeed, 50) + 300;
      setTimeout(() => this.blankSampleCheck(image, inactiveLayer), delay);
    }
  },

  // Build a URL to the node_helper image proxy. Used for diagnostic fetches
  // because WPE blocks cross-origin fetch() to Immich.
  proxyUrl: function (url) {
    return "/" + this.name + "/img?u=" + encodeURIComponent(url);
  },

  // --- Diagnostics -----------------------------------------------------------

  recordFailure: function (reason, image, extra) {
    if (!this.diag) return;
    const entry = {
      ts: new Date().toISOString(),
      reason: reason,
      index: this.currentImageIndex,
      url: image && image.url,
      fileName: image && image.originalFileName,
      extra: extra || null,
    };
    this.diag.failures.unshift(entry);
    const cap = this.config.diagMaxFailures || 25;
    if (this.diag.failures.length > cap) this.diag.failures.length = cap;
    this.diag.failuresByReason[reason] = (this.diag.failuresByReason[reason] || 0) + 1;
    this.diag.lastBlank = entry;
    try {
      Log.warn("MMM-ImmichSlideShow BLANK[" + reason + "] " + (entry.fileName || entry.url || "?") + (extra ? " " + JSON.stringify(extra) : ""));
    } catch (e) { /* noop */ }
    // Also relay to the node helper so the failure is visible in journalctl.
    try { this.sendSocketNotification("DIAG_FAILURE", entry); } catch (e) { /* noop */ }
    this.updateDiagUi();
  },

  blankSampleCheck: async function (image, layer) {
    // Sample 16x16 pixels of the shown image to detect "painted blank"
    // frames. We fetch the URL separately rather than using the live <img>,
    // so the canvas is populated from a blob (same-origin) and we do not
    // have to set crossOrigin on the live layer. WPE caches HTTP responses,
    // so this re-fetch usually hits the local cache.
    try {
      if (!layer || !image) return;
      if (!layer.classList.contains("active")) return; // swapped away
      if (!layer.naturalWidth || !layer.naturalHeight) {
        this.recordFailure("post-swap-empty", image, { w: layer.naturalWidth, h: layer.naturalHeight });
        return;
      }
      let bmp;
      try {
        const resp = await fetch(this.proxyUrl(image.url), { cache: "force-cache" });
        if (!resp.ok) {
          this.recordFailure("sample-fetch-http", image, { status: resp.status });
          return;
        }
        const blob = await resp.blob();
        bmp = await createImageBitmap(blob, { resizeWidth: 16, resizeHeight: 16, resizeQuality: "low" }); /* 2026-12-04: avoid allocating a full-size bitmap just to sample 16x16 pixels */
      } catch (e) {
        // Not a slideshow failure - the live layer may still be painting ok.
        // Record anyway so we can see fetch issues in the overlay.
        this.recordFailure("sample-fetch-failed", image, { err: String(e && e.message || e) });
        return;
      }
      const S = 16;
      const cv = document.createElement("canvas");
      cv.width = S; cv.height = S;
      const ctx = cv.getContext("2d");
      ctx.drawImage(bmp, 0, 0, S, S);
      if (bmp.close) bmp.close();
      let data;
      try { data = ctx.getImageData(0, 0, S, S).data; }
      catch (e) { return; } // tainted canvas (should not happen with blob)
      let minY = 255, maxY = 0;
      for (let i = 0; i < data.length; i += 4) {
        const y = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const span = maxY - minY;
      const threshold = this.config.diagBlankSpanThreshold || 2;
      if (span < threshold) {
        this.recordFailure("blank-pixels", image, {
          minY: Math.round(minY),
          maxY: Math.round(maxY),
          span: Math.round(span),
          natW: layer.naturalWidth,
          natH: layer.naturalHeight,
        });
        layer.dataset.blankStatus = "failed";
      } else {
        this.diag.successfulPaints++;
        layer.dataset.blankStatus = "ok";
      }
    } catch (e) {
      // Never let diagnostics break the slideshow.
      try { Log.warn("MMM-ImmichSlideShow blankSampleCheck threw: " + e); } catch (ee) {}
    }
  },

  buildDiagBadge: function () {
    const b = document.createElement("div");
    b.id = this.identifier + "-diag-badge";
    b.className = "immich-diag-badge";
    b.style.display = "none";
    b.title = "Tap for blank-image diagnostics";
    b.innerHTML = "⚠ 0";
    return b;
  },

  buildDiagOverlay: function () {
    const o = document.createElement("div");
    o.id = this.identifier + "-diag-overlay";
    o.className = "immich-diag-overlay";
    o.style.display = "none";
    return o;
  },

  updateDiagUi: function () {
    const b = document.getElementById(this.identifier + "-diag-badge");
    if (b) {
      const n = this.diag.failures.length;
      if (n > 0) {
        b.style.display = "";
        b.innerHTML = "⚠ " + n;
      } else {
        b.style.display = "none";
      }
    }
    if (this.diag.overlayVisible) {
      this.renderDiagOverlay();
    }
  },

  renderDiagOverlay: function () {
    const o = document.getElementById(this.identifier + "-diag-overlay");
    if (!o) return;
    const img = this.allImages[this.currentImageIndex] || {};
    const act = document.getElementById("immich-layer-" + this.activeLayer);
    const lines = [];
    lines.push("<b>MMM-ImmichSlideShow &mdash; diagnostics</b>");
    lines.push("Images loaded: " + this.allImages.length + ", current idx " + this.currentImageIndex);
    lines.push("Swaps attempted: " + this.diag.swapAttempts + ", painted ok: " + this.diag.successfulPaints);
    lines.push("Active layer: " + this.activeLayer + " (" + (act ? act.naturalWidth + "x" + act.naturalHeight : "?") + ", paint " + (act && act.dataset.blankStatus || "?") + ")");
    lines.push("Current file: " + this.escapeHtml(img.originalFileName || "-"));
    lines.push("Current URL : " + this.escapeHtml((img.url || "-").replace(/key=[^&]+/, "key=…")));
    lines.push("Total blanks recorded: " + this.diag.failures.length);
    for (const [k, v] of Object.entries(this.diag.failuresByReason)) {
      lines.push("&nbsp;&nbsp;" + this.escapeHtml(k) + ": " + v);
    }
    lines.push("&nbsp;");
    lines.push("<b>Recent blanks (newest first):</b>");
    if (this.diag.failures.length === 0) {
      lines.push("&nbsp;&nbsp;(none)");
    } else {
      for (const f of this.diag.failures.slice(0, 15)) {
        const when = (f.ts || "").slice(11, 19);
        const what = this.escapeHtml(f.fileName || (f.url || "?").slice(-50));
        let extra = "";
        if (f.extra) {
          try { extra = " " + this.escapeHtml(JSON.stringify(f.extra)); }
          catch (e) { extra = ""; }
        }
        lines.push("&nbsp;&nbsp;" + when + " [" + this.escapeHtml(f.reason) + "] " + what + extra);
      }
    }
    lines.push("&nbsp;");
    lines.push("<i>Tap outside this panel to close</i>");
    o.innerHTML = lines.map(l => "<div>" + l + "</div>").join("");
  },

  toggleDiagOverlay: function () {
    this.diag.overlayVisible = !this.diag.overlayVisible;
    const o = document.getElementById(this.identifier + "-diag-overlay");
    if (!o) return;
    if (this.diag.overlayVisible) {
      o.style.display = "";
      this.renderDiagOverlay();
    } else {
      o.style.display = "none";
    }
  },

  escapeHtml: function (s) {
    if (s == null) return "";
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  },

  // --- End diagnostics -------------------------------------------------------

  fetchAlbumData: function () {
    this.sendSocketNotification("FETCH_ALBUMS", {
      immichUrl: this.config.immichUrl,
      apiKey: this.config.apiKey,
      albumNames: this.config.albums,
    });
  },

  socketNotificationReceived: function (notification, payload) {
    if (notification === "ALBUMS_DATA") {
      this.albumData = payload.albums;
      this.allImages = payload.images;
      this.loaded = true;
      this.error = null;
      // Rebuild the DOM only here (initial load / hourly refresh), not per image.
      this.updateDom();
    } else if (notification === "FETCH_ERROR") {
      this.error = payload.error;
      this.loaded = true;
      this.updateDom();
    }
  },

  isPortraitImage: function (image) {
    if (!image.exifInfo) return false;

    const width = image.exifInfo.exifImageWidth || 0;
    const height = image.exifInfo.exifImageHeight || 0;

    // If we have dimensions, check if height > width
    if (width > 0 && height > 0) {
      return height > width;
    }

    // Check orientation tag if available
    const orientation = image.exifInfo.orientation;
    // Orientations 5, 6, 7, 8 are rotated 90 degrees (portrait)
    if (orientation && [5, 6, 7, 8].includes(parseInt(orientation))) {
      return true;
    }

    return false;
  },
});
