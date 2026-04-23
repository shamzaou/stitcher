# Offline Site Downloader

An Edge/Chromium Manifest V3 extension that supports two capture modes:

- `Save current page`: exports the active tab as an `.mhtml` file.
- `Mirror website`: crawls same-origin HTML pages, downloads discovered assets, and rewrites internal references for local offline browsing.
- `Stitched output`: each mirror run also produces a single `stitched-site.html` file that combines the crawled pages into one offline document with a table of contents.

## What this version can do

- Save the current page in one click.
- Crawl a website tree from a starting URL.
- Limit total pages and assets per page.
- Save mirrored content into a timestamped folder under your browser downloads directory.
- Generate a simple text report listing saved pages and crawl errors.
- Generate a stitched single-file view of the mirrored pages.

## Practical limits

This is possible, but not perfect for every site. The crawler works best on mostly static or server-rendered sites.

Known limitations:

- It only follows links on the same origin as the start URL.
- Heavily client-rendered SPAs may not restore properly offline.
- Authenticated pages may fail once cookies/session state are gone.
- Some assets or API-driven content may be blocked by CORS, bot protection, or anti-scraping controls.
- Very large mirrors can be slow because the extension saves each file through the browser downloads API.

## Usage note

This tool is intended for personal use and for downloading content you have the right to access. Users are responsible for complying with website terms of service and applicable laws.

## Load in Edge

1. Open `edge://extensions`.
2. Enable `Developer mode`.
3. Click `Load unpacked`.
4. Select this folder:
   `/Users/shamz/Desktop/Projects/web_downloader_ext`

## Usage

### Save current page

1. Open the page you want in Edge.
2. Click the extension icon.
3. Click `Save current page`.
4. Choose where to save the generated `.mhtml` file.

### Mirror website

1. Open the extension popup.
2. Enter a starting URL, or keep the active tab URL.
3. Set `Max pages` and `Assets per page`.
4. Click `Mirror website`.
5. Wait for the crawl to finish. Files are saved under:
   `Downloads/offline-site-downloader/<host>-<timestamp>/`

The saved site report is written to:

- `offline-site-downloader-report.txt`

The stitched single-document output is written to:

- `stitched-site.html`

HTML pages are saved under:

- `pages/...`

Assets are saved under:

- `assets/...`

## Suggested next improvements

- Add include/exclude path rules.
- Add a depth limit and robots.txt handling.
- Detect and save CSS-imported assets more accurately.
- Persist crawl history in extension storage.
- Add retry logic and throttling controls.
