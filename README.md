# Oliver McInroy & Co. — Quality Inspection

A self-contained, offline-capable web app for manufacturing quality inspections.
Fill in product/buyer details, complete the checklist, capture and annotate photo
evidence, sign, and generate a professional PDF report. Everything runs in the
browser — no server, no account, no internet required after first load.

## What's included

| File | Purpose |
|------|---------|
| `index.html` | App markup |
| `app.js` | All application logic |
| `styles.css` | Styling |
| `vendor/jspdf.umd.min.js` | PDF engine, bundled locally (works offline) |
| `manifest.webmanifest` | PWA metadata (installable) |
| `service-worker.js` | Offline app-shell caching |
| `icons/` | App / home-screen icons |

## Deploying (must be served over HTTPS)

The camera and PWA install **require a secure context** — that means HTTPS, or
`http://localhost` during development. Opening the files directly from disk
(`file://…`) or over plain `http://<LAN-IP>` will disable the in-app camera (the
app automatically falls back to the device's native camera in that case, but for
the best experience use HTTPS).

Any static host works. Examples:

- **Netlify / Vercel / Cloudflare Pages / GitHub Pages** — drag-and-drop or
  connect the folder; HTTPS is automatic.
- **Your own server (nginx/Apache)** — copy the folder into the web root behind
  a TLS certificate (e.g. Let's Encrypt).
- **Local test:** from this folder run any static server over localhost, e.g.
  `npx serve` or `python -m http.server 8000`, then open `http://localhost:8000`.

No build step is required — it is plain HTML/CSS/JS.

## Installing on a device (optional)

Because it's a PWA, users can "Add to Home Screen" (Android Chrome / iOS Safari)
or install it from the desktop browser address bar. Installed, it launches
full-screen and runs fully offline.

## Cross-device reliability notes

- **PDF saving** uses the platform share sheet on mobile (Save to Files / send to
  chat) and a direct download on desktop, with automatic fallbacks. If a save is
  ever blocked, the "Report Generated" dialog keeps a **Download / Share PDF**
  button so the report is never lost.
- **Camera:** the in-app camera (with shutter sound) is used on HTTPS. If camera
  permission is denied or unavailable (e.g. inside an in-app browser such as
  Instagram/Facebook/WhatsApp), the app falls back to the phone's native camera.
- **Storage:** inspection history is kept on the device (`localStorage`). If
  storage fills up, the oldest records are trimmed automatically. Photos are not
  retained in history (to save space) — generate/save the PDF to keep the
  evidence.

## Updating

After changing any file, bump `CACHE_VERSION` in `service-worker.js`. Installed
clients fetch `index.html`, `app.js` and `styles.css` network-first (with an
offline cache fallback), and the app **auto-reloads once** when the new service
worker takes over — so users pick up the new version without a manual refresh.
If any essential file fails to fetch during an update, the new worker is
discarded and the previous working version is kept (no half-broken installs).

## Capacity notes

- Up to **12 photos per section** are kept (a guard so long inspections can't
  exhaust memory on low-end phones). Generate the PDF to preserve the evidence.
- Inspection history is capped at the **100 most recent** records on the device.
