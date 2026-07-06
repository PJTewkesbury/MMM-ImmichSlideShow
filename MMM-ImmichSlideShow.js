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
    const layer1 = this.buildLayer(1, this.allImages[this.currentImageIndex]);
    layer1.classList.add("active");
    const layer2 = this.buildLayer(2, null);
    this.activeLayer = 1;

    container.appendChild(layer1);
    container.appendChild(layer2);

    // Single info overlay, reused across swaps
    const info = document.createElement("div");
    info.id = this.identifier + "-info";
    info.className = "image-info";
    container.appendChild(info);
    this.renderInfo(info, this.allImages[this.currentImageIndex]);

    wrapper.appendChild(container);

    // Digital clock overlay
    wrapper.appendChild(this.buildClock());

    // Warm the cache for the next image so the first transition is instant
    this.preload((this.currentImageIndex + 1) % this.allImages.length);

    return wrapper;
  },

  buildLayer: function (id, image) {
    const img = document.createElement("img");
    img.id = "immich-layer-" + id;
    img.className = "immich-image-layer";
    // Set the crossfade duration from config (0/near-0 = hard cut, still gapless)
    img.style.transitionDuration = this.config.transitionSpeed + "ms";
    if (image) {
      img.src = image.url;
      img.alt = image.originalFileName || "Immich Image";
      img.classList.add(this.isPortraitImage(image) ? "portrait" : "landscape");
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
      parts.push("⭐".repeat(exif.rating));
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

  // Preload an image into the browser cache without touching the DOM.
  preload: function (index) {
    const image = this.allImages[index];
    if (!image) return;
    const loader = new Image();
    loader.src = image.url;
  },

  nextImage: function () {
    if (this.allImages.length < 2 || this.swapInProgress) return;

    this.swapInProgress = true;
    const nextIndex = (this.currentImageIndex + 1) % this.allImages.length;
    const nextImage = this.allImages[nextIndex];

    // Ensure the image is decoded before swapping so the crossfade is gapless.
    // It has usually been preloaded already, so onload fires from cache.
    const loader = new Image();
    loader.onload = () => {
      this.swapTo(nextIndex);
      // Warm the following image during this display interval
      this.preload((nextIndex + 1) % this.allImages.length);
      this.swapInProgress = false;
    };
    loader.onerror = () => {
      Log.error("MMM-ImmichSlideShow: failed to load " + nextImage.url);
      // Skip the broken image so we don't get stuck on it
      this.currentImageIndex = nextIndex;
      this.swapInProgress = false;
    };
    loader.src = nextImage.url;
  },

  swapTo: function (index) {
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

    // Prepare the incoming (currently hidden) layer. Its src is already cached.
    inactiveLayer.src = image.url;
    inactiveLayer.alt = image.originalFileName || "Immich Image";
    inactiveLayer.className = "immich-image-layer " + (this.isPortraitImage(image) ? "portrait" : "landscape");

    // Update the caption for the incoming image
    const info = document.getElementById(this.identifier + "-info");
    this.renderInfo(info, image);

    // Crossfade: reveal the incoming layer, hide the outgoing one
    inactiveLayer.classList.add("active");
    activeLayer.classList.remove("active");

    this.activeLayer = inactiveLayerId;
    this.currentImageIndex = index;
  },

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
