# Self-hosted webfonts

These files are the latin subsets served by Google Fonts, copied here so the
extension never makes a third-party font request.

| File | Family | Weight |
|---|---|---|
| `barlow-condensed-500.woff2` | Barlow Condensed | 500 |
| `barlow-condensed-600.woff2` | Barlow Condensed | 600 |
| `barlow-condensed-700.woff2` | Barlow Condensed | 700 |
| `ibm-plex-mono-400.woff2` | IBM Plex Mono | 400 |
| `ibm-plex-mono-500.woff2` | IBM Plex Mono | 500 |
| `ibm-plex-sans-var.woff2` | IBM Plex Sans (variable) | 400–600 |

- `popup/popup.css` references these files directly.
- `content/fonts.js` embeds the same files as `data:` URIs, because Instagram's
  `font-src` CSP allows `data:` but not `chrome-extension://` URLs. That keeps
  the in-page panel on-brand even though the page forbids remote stylesheets.

All fonts are licensed under the SIL Open Font License 1.1:

- Barlow Condensed — Copyright 2017 The Barlow Project Authors
  (<https://github.com/jpt/barlow>)
- IBM Plex — Copyright 2017 IBM Corp.
  (<https://github.com/IBM/plex>)
