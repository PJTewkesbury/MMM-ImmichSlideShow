const NodeHelper = require("node_helper");
const https = require("https");
const http = require("http");

module.exports = NodeHelper.create({
  start: function() {
    console.log("Starting node helper for: " + this.name);

    // Same-origin image proxy, used by the slideshow's diagnostic fetch()
    // paths. WPEWebKit on the Pi refuses cross-origin fetch() to Immich
    // with "Load failed" regardless of credentials mode, even though the
    // <img> tag and curl both work. Proxying via node means the browser
    // only has to fetch() from http://127.0.0.1:8080 (same-origin).
    const self = this;
    this.expressApp.get("/" + this.name + "/img", function (req, res) {
      try {
        const target = req.query.u;
        if (!target) { res.sendStatus(400); return; }
        const u = new URL(target);
        if (u.protocol !== "https:" && u.protocol !== "http:") { res.sendStatus(400); return; }
        // Defence in depth: only allow proxying to public hosts.
        const host = u.hostname;
        if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|localhost$|::1$)/.test(host)) {
          res.sendStatus(400); return;
        }
        const protocol = u.protocol === "https:" ? https : http;
        const upstream = protocol.get({
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          headers: { "Accept": "image/*" },
        }, function (up) {
          res.status(up.statusCode);
          if (up.headers["content-type"]) res.setHeader("Content-Type", up.headers["content-type"]);
          if (up.headers["content-length"]) res.setHeader("Content-Length", up.headers["content-length"]);
          res.setHeader("Cache-Control", "public, max-age=3600");
          up.pipe(res);
        });
        upstream.on("error", function (err) {
          try { res.status(502).send(String(err.message || err)); } catch (e) { /* closed */ }
        });
      } catch (e) {
        try { res.status(400).send(String(e.message || e)); } catch (ee) { /* closed */ }
      }
    });
    console.log("MMM-ImmichSlideShow image proxy mounted at /" + this.name + "/img");
  },

  socketNotificationReceived: function(notification, payload) {
    if (notification === "FETCH_ALBUMS") {
      this.fetchAlbumsData(payload);
    } else if (notification === "DIAG_FAILURE") {
      try {
        const p = payload || {};
        const label = p.fileName || (p.url ? p.url.slice(-60) : "?");
        let extra = "";
        if (p.extra) { try { extra = " " + JSON.stringify(p.extra); } catch(e) {} }
        console.warn("[MMM-ImmichSlideShow DIAG] " + p.ts + " [" + p.reason + "] " + label + extra);
      } catch (e) { /* ignore */ }
    }
  },

  fetchAlbumsData: async function(config) {
    try {
      // First, get all albums to find the ones we want
      const albums = await this.makeRequest(
        config.immichUrl,
        "/api/albums",
        "GET",
        config.apiKey
      );

      const albumData = [];
      const allImages = [];

      // Filter albums by name
      const targetAlbums = albums.filter(album => 
        config.albumNames.includes(album.albumName)
      );

      // For each target album, get shared link and assets
      for (const album of targetAlbums) {
        try {
          // Get or create shared link for this album
          let sharedLink = await this.getSharedLink(config, album.id);
          
          if (!sharedLink) {
            // Create a new shared link if one doesn't exist
            sharedLink = await this.createSharedLink(config, album.id);
          }

          if (sharedLink && sharedLink.key) {
            // Get album assets. Immich v3 removed the inline assets array from
            // GET /api/albums/{id}, so fetch them via the metadata search endpoint.
            const albumAssets = await this.getAlbumAssets(config, album.id);

            // Build image URLs using shared link
            if (albumAssets && albumAssets.length > 0) {
              albumAssets.forEach(asset => {
                const imageUrl = `${config.immichUrl}/api/assets/${asset.id}/thumbnail?key=${sharedLink.key}&size=preview`;
                
                // Build location string from exif data
                let location = null;
                if (asset.exifInfo) {
                  const locationParts = [];
                  if (asset.exifInfo.city) locationParts.push(asset.exifInfo.city);
                  if (asset.exifInfo.state) locationParts.push(asset.exifInfo.state);
                  if (asset.exifInfo.country) locationParts.push(asset.exifInfo.country);
                  
                  if (locationParts.length > 0) {
                    location = locationParts.join(", ");
                  }
                }
                
                allImages.push({
                  id: asset.id,
                  url: imageUrl,
                  albumName: album.albumName,
                  sharedKey: sharedLink.key,
                  originalFileName: asset.originalFileName,
                  exifInfo: asset.exifInfo || {},
                  location: location
                });
              });

              albumData.push({
                albumId: album.id,
                albumName: album.albumName,
                sharedKey: sharedLink.key,
                assetCount: albumAssets.length
              });
            }
          }
        } catch (error) {
          console.error(`Error processing album ${album.albumName}:`, error.message);
        }
      }

      // Shuffle images for variety
      this.shuffleArray(allImages);

      this.sendSocketNotification("ALBUMS_DATA", {
        albums: albumData,
        images: allImages
      });

    } catch (error) {
      console.error("Error fetching albums:", error);
      this.sendSocketNotification("FETCH_ERROR", {
        error: error.message
      });
    }
  },

  getAlbumAssets: async function(config, albumId) {
    // Immich v3 no longer returns assets from GET /api/albums/{id}.
    // Retrieve them via POST /api/search/metadata (paginated).
    const assets = [];
    let page = 1;
    while (page) {
      const result = await this.makeRequest(
        config.immichUrl,
        "/api/search/metadata",
        "POST",
        config.apiKey,
        { albumIds: [albumId], page: page, size: 250 }
      );
      const bucket = (result && result.assets) || {};
      const items = bucket.items || [];
      assets.push(...items);
      page = bucket.nextPage ? parseInt(bucket.nextPage, 10) : 0;
    }

    // The metadata search does not include exifInfo, which the module uses for
    // date/location/camera captions. Enrich each asset with a bounded number of
    // concurrent per-asset detail requests.
    const concurrency = 8;
    for (let i = 0; i < assets.length; i += concurrency) {
      const chunk = assets.slice(i, i + concurrency);
      await Promise.all(chunk.map(async (asset) => {
        try {
          const detail = await this.makeRequest(
            config.immichUrl,
            `/api/assets/${asset.id}`,
            "GET",
            config.apiKey
          );
          const ex = detail.exifInfo || {};
          // Keep only the fields the frontend uses, to shrink the
          // socket payload and per-image memory footprint.
          asset.exifInfo = {
            dateTimeOriginal: ex.dateTimeOriginal,
            make: ex.make,
            model: ex.model,
            rating: ex.rating,
            orientation: ex.orientation,
            exifImageWidth: ex.exifImageWidth,
            exifImageHeight: ex.exifImageHeight,
            city: ex.city,
            state: ex.state,
            country: ex.country,
          };
        } catch (e) {
          asset.exifInfo = asset.exifInfo || {};
        }
      }));
    }

    return assets;
  },

  getSharedLink: async function(config, albumId) {
    try {
      const sharedLinks = await this.makeRequest(
        config.immichUrl,
        "/api/shared-links",
        "GET",
        config.apiKey
      );

      // Find existing shared link for this album
      const link = sharedLinks.find(link => 
        link.album && link.album.id === albumId
      );

      return link || null;
    } catch (error) {
      console.error("Error getting shared links:", error.message);
      return null;
    }
  },

  createSharedLink: async function(config, albumId) {
    try {
      const sharedLink = await this.makeRequest(
        config.immichUrl,
        "/api/shared-links",
        "POST",
        config.apiKey,
        {
          type: "ALBUM",
          albumId: albumId,
          showMetadata: true,
          allowDownload: false
        }
      );

      return sharedLink;
    } catch (error) {
      console.error("Error creating shared link:", error.message);
      return null;
    }
  },

  makeRequest: function(baseUrl, path, method, apiKey, body = null) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, baseUrl);
      const protocol = url.protocol === "https:" ? https : http;

      const options = {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: method,
        headers: {
          "x-api-key": apiKey,
          "Accept": "application/json"
        }
      };

      if (body) {
        const bodyString = JSON.stringify(body);
        options.headers["Content-Type"] = "application/json";
        options.headers["Content-Length"] = Buffer.byteLength(bodyString);
      }

      const req = protocol.request(options, (res) => {
        let data = "";

        res.on("data", (chunk) => {
          data += chunk;
        });

        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(data);
              resolve(parsed);
            } catch (e) {
              resolve(data);
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        });
      });

      req.on("error", (error) => {
        reject(error);
      });

      if (body) {
        req.write(JSON.stringify(body));
      }

      req.end();
    });
  },

  shuffleArray: function(array) {
    for (let i = array.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [array[i], array[j]] = [array[j], array[i]];
    }
  }
});
