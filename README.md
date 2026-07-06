# MMM-ImmichSlideShow

A [MagicMirror²](https://magicmirror.builders/) module that displays a full-screen
slideshow of photos from one or more [Immich](https://immich.app/) albums, with an
overlaid digital clock and optional photo captions (date, location, camera).

## Features

- Display photos from one or more Immich albums.
- **Gapless crossfade** between images: two stacked image layers are pre-rendered and
  swapped by fading opacity, so the screen is never blank between photos.
- **Next image is preloaded** during the current display interval, so transitions are
  instant regardless of image size or network latency.
- Optional captions: date taken, location, camera make/model, filename, star rating.
- Overlaid digital clock (date + HH:MM:SS).
- Portrait photos are letterboxed; landscape photos fill the screen.
- Compatible with **Immich v3+** (uses the metadata search API — see *How It Works*).
- No external npm dependencies (uses only Node.js built-in modules).

## Installation

```bash
cd ~/MagicMirror/modules
git clone https://github.com/PJTewkesbury/MMM-ImmichSlideShow
cd MMM-ImmichSlideShow
npm install
```

## Configuration

Add the module to your `config/config.js`:

```javascript
{
  module: "MMM-ImmichSlideShow",
  position: "fullscreen_below", // recommended: full-screen background
  config: {
    immichUrl: "http://your-immich-server:2283",
    apiKey: "your-immich-api-key",
    albums: ["Family Photos", "Vacation 2024", "Nature"],
    updateInterval: 30000,  // 30s between photos
    transitionSpeed: 1000,  // crossfade duration in ms (use a small value, e.g. 10, for a near-instant cut)
    showImageInfo: true,
    showDate: true,
    showLocation: true,
    showCamera: false,
    showFileName: false,
    showImageRating: false
  }
}
```

## Configuration Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `immichUrl` | `string` | `"http://your-immich-server:2283"` | URL of your Immich server. |
| `apiKey` | `string` | `"your-api-key-here"` | Your Immich API key. |
| `albums` | `array` | `[]` | Album names to display (case-sensitive, must match exactly). |
| `updateInterval` | `number` | `3000` | Time each photo is shown, in milliseconds. |
| `transitionSpeed` | `number` | `1000` | Crossfade duration in milliseconds. Set very low (e.g. `10`) for an effectively instant, still-gapless cut. |
| `refreshInterval` | `number` | `3600000` | How often the album list/assets are re-fetched from Immich (default 1 hour). |
| `showImageInfo` | `boolean` | `true` | Master switch for the caption overlay. |
| `showDate` | `boolean` | `true` | Show the date the photo was taken (from EXIF). |
| `showLocation` | `boolean` | `true` | Show location (city, state, country from EXIF). |
| `showCamera` | `boolean` | `false` | Show camera make/model (from EXIF). |
| `showFileName` | `boolean` | `false` | Show the original filename. |
| `showImageRating` | `boolean` | `true` | Show the Immich star rating (⭐) if set. |

> **Note:** The `transition`, `imageWidth`, `imageHeight`, `maxWidth`, and `maxHeight`
> options from earlier versions are no longer used — photos are sized full-screen via
> CSS (`object-fit`). The transition is always a crossfade; its duration is controlled
> by `transitionSpeed`.

## Getting Your Immich API Key

1. Log in to the Immich web interface.
2. Open **Account Settings** (profile icon) → **API Keys**.
3. Click **New API Key**, name it (e.g. `MagicMirror`).
4. Grant these permissions: **`album.read`**, **`asset.read`**, **`sharedLink.read`**.
   Also grant **`sharedLink.create`** if you want the module to create album share
   links automatically (see below). Copy the key into your config.

### About shared links

Browsers can't send an API-key header when loading `<img>` tags, so the module serves
thumbnails using an Immich **album shared link** key (`?key=...`) instead. For each
configured album the module looks for an existing shared link; if none exists it tries
to create one (requires `sharedLink.create`). If your key lacks that permission, simply
create a share link for each album once in the Immich UI (album → Share → Create link),
and `sharedLink.read` is enough thereafter.

## How It Works

1. Fetches all albums from Immich (`GET /api/albums`) and filters by your `albums` names.
2. For each matched album, finds (or creates) an album shared link.
3. Retrieves the album's photos via **`POST /api/search/metadata`** (`albumIds`,
   paginated). *Immich v3 removed the inline `assets` array from `GET /api/albums/{id}`,
   so the search API is used instead.*
4. Enriches each photo with EXIF (`GET /api/assets/{id}`) for the date/location/camera
   captions.
5. In the browser, two stacked `<img>` layers crossfade: the next image is preloaded,
   then revealed by toggling opacity — no DOM rebuild and no black frame between photos.

## Troubleshooting

### Module shows "No images found in albums"
- Confirm the album exists and contains photos, and that the name matches **exactly**
  (case-sensitive).
- Confirm the API key can read the album: `curl -H "x-api-key: KEY" IMMICH_URL/api/albums`.
- On **Immich v3+**, verify assets come back from the search API:
  `curl -X POST -H "x-api-key: KEY" -H "Content-Type: application/json" \
   -d '{"albumIds":["ALBUM_ID"]}' IMMICH_URL/api/search/metadata`.

### Photos don't display but captions/errors don't appear
- The image `<img>` uses a shared-link key. Ensure a share link exists for the album
  (or that the key has `sharedLink.create`). Test a thumbnail URL directly:
  `IMMICH_URL/api/assets/ASSET_ID/thumbnail?key=SHARED_KEY&size=preview`.

### Verifying / logs
- Verify `immichUrl` is reachable from the machine running MagicMirror.
- Check MagicMirror's logs (browser dev console for client-side errors, or your process
  manager's logs — e.g. `journalctl --user -u magicmirror` or `pm2 logs MagicMirror`,
  depending on how MagicMirror is supervised).

### Module not appearing
- Confirm it lives in `~/MagicMirror/modules/MMM-ImmichSlideShow/` and all files are present.
- Restart MagicMirror.
