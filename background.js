const DEFAULTS = {
  maxPages: 100,
  maxAssetsPerPage: 50
};

const state = {
  activeJob: null,
  lastResult: null
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ defaults: DEFAULTS });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "save-current-page") {
    saveCurrentPage()
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "start-crawl") {
    startCrawl(message.payload)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "get-status") {
    sendResponse({
      ok: true,
      result: {
        activeJob: state.activeJob,
        lastResult: state.lastResult
      }
    });
  }
});

async function saveCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = tab?.id;

  if (!tabId || !tab?.url) {
    throw new Error("Open the popup from the page you want to save.");
  }

  const mhtmlBlob = await chrome.pageCapture.saveAsMHTML({ tabId });
  const dataUrl = await blobToDataUrl(mhtmlBlob);
  const pageUrl = new URL(tab.url);
  const filename = buildSafeFilename(pageUrl.hostname, pageUrl.pathname || "index");

  const downloadId = await chrome.downloads.download({
    url: dataUrl,
    filename: `offline-site-downloader/current-page/${filename}.mhtml`,
    saveAs: true
  });

  state.lastResult = {
    type: "save-current-page",
    downloadId,
    savedAt: new Date().toISOString(),
    sourceUrl: pageUrl.toString()
  };

  return state.lastResult;
}

async function startCrawl(payload) {
  if (state.activeJob) {
    throw new Error("A crawl is already running.");
  }

  const startUrl = new URL(payload?.startUrl);
  const maxPages = clampNumber(payload?.maxPages, 1, 1000, DEFAULTS.maxPages);
  const maxAssetsPerPage = clampNumber(
    payload?.maxAssetsPerPage,
    1,
    250,
    DEFAULTS.maxAssetsPerPage
  );

  state.activeJob = {
    type: "crawl",
    startedAt: new Date().toISOString(),
    startUrl: startUrl.toString(),
    maxPages,
    maxAssetsPerPage,
    pagesProcessed: 0,
    assetsDownloaded: 0,
    queueSize: 1,
    lastUrl: startUrl.toString(),
    errors: []
  };

  try {
    const result = await crawlSite(startUrl, { maxPages, maxAssetsPerPage });
    state.lastResult = result;
    return result;
  } finally {
    state.activeJob = null;
  }
}

async function crawlSite(startUrl, limits) {
  const queue = [normalizePageUrl(startUrl.toString())];
  const seenPages = new Set();
  const downloadedAssets = new Set();
  const downloadedPages = [];
  const stitchedPages = [];
  const errors = [];
  const rootFolder = buildRootFolderName(startUrl);

  while (queue.length > 0 && seenPages.size < limits.maxPages) {
    const pageUrl = queue.shift();
    if (!pageUrl || seenPages.has(pageUrl)) {
      continue;
    }

    seenPages.add(pageUrl);
    updateJobProgress({
      pagesProcessed: seenPages.size - 1,
      queueSize: queue.length,
      lastUrl: pageUrl
    });

    try {
      const page = await capturePageHtml(pageUrl);
      const html = page.text;
      const pagePath = toOfflineHtmlPath(new URL(page.finalUrl || pageUrl));
      const rewrittenHtml = rewriteHtmlReferences(
        html,
        page.finalUrl || pageUrl,
        pagePath
      );

      await downloadTextFile(
        `${rootFolder}/${pagePath}`,
        rewrittenHtml,
        "text/html;charset=utf-8"
      );
      const finalPageUrl = normalizePageUrl(page.finalUrl || pageUrl);
      downloadedPages.push(finalPageUrl);
      stitchedPages.push(buildStitchedPageEntry(html, finalPageUrl, pagePath));

      const discoveredPages = extractLinks(html, finalPageUrl);
      for (const discovered of discoveredPages) {
        if (!seenPages.has(discovered) && !queue.includes(discovered)) {
          queue.push(discovered);
        }
      }

      const assetUrls = extractAssets(html, finalPageUrl).slice(
        0,
        limits.maxAssetsPerPage
      );

      for (const assetUrl of assetUrls) {
        if (downloadedAssets.has(assetUrl)) {
          continue;
        }

        downloadedAssets.add(assetUrl);
        try {
          await downloadAsset(assetUrl, rootFolder);
        } catch (error) {
          errors.push(`Asset failed: ${assetUrl} (${error.message})`);
        }
      }
    } catch (error) {
      errors.push(`Page failed: ${pageUrl} (${error.message})`);
    }

    updateJobProgress({
      pagesProcessed: seenPages.size,
      queueSize: queue.length,
      assetsDownloaded: downloadedAssets.size,
      errors
    });
  }

  const summary = buildSummary({
    startUrl,
    downloadedPages,
    assetCount: downloadedAssets.size,
    errors
  });

  await downloadTextFile(
    `${rootFolder}/offline-site-downloader-report.txt`,
    summary,
    "text/plain;charset=utf-8"
  );

  if (stitchedPages.length > 0) {
    let mermaidScriptPath = "";
    try {
      mermaidScriptPath = await ensureMermaidAsset(rootFolder);
    } catch (error) {
      errors.push(`Mermaid runtime failed: ${error.message}`);
    }

    await downloadTextFile(
      `${rootFolder}/stitched-site.html`,
      buildStitchedHtmlDocument(startUrl, stitchedPages, { mermaidScriptPath }),
      "text/html;charset=utf-8"
    );
  }

  return {
    type: "crawl",
    startUrl: startUrl.toString(),
    pagesDownloaded: downloadedPages.length,
    assetsDownloaded: downloadedAssets.size,
    errors,
    savedAt: new Date().toISOString(),
    folder: rootFolder
  };
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/html")) {
    throw new Error(`Expected HTML but got ${contentType}`);
  }

  return {
    text: await response.text(),
    finalUrl: response.url
  };
}

async function capturePageHtml(url) {
  let tabId = null;

  try {
    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab.id;

    if (!tabId) {
      throw new Error("Tab creation failed");
    }

    await waitForTabComplete(tabId);
    await delay(1200);

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: captureRenderedDocument
    });

    if (!result?.html || !result?.finalUrl) {
      throw new Error("Rendered capture returned no HTML");
    }

    return {
      text: result.html,
      finalUrl: result.finalUrl
    };
  } catch {
    return fetchText(url);
  } finally {
    if (tabId) {
      try {
        await chrome.tabs.remove(tabId);
      } catch {
        // Ignore closed tabs.
      }
    }
  }
}

async function waitForTabComplete(tabId, timeoutMs = 30000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") {
      return;
    }

    await delay(250);
  }

  throw new Error(`Timed out waiting for tab ${tabId} to load`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureRenderedDocument() {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    if (document.fonts?.ready) {
      await Promise.race([document.fonts.ready, wait(1500)]);
    }
  } catch {
    // Ignore font readiness failures.
  }

  const scroller = document.scrollingElement || document.documentElement;
  const maxScroll = Math.max(scroller.scrollHeight - window.innerHeight, 0);
  const steps = maxScroll > 0 ? 6 : 1;

  for (let step = 0; step <= steps; step += 1) {
    const position = Math.round((maxScroll * step) / Math.max(steps, 1));
    window.scrollTo(0, position);
    await wait(350);
  }

  const mermaidNodes = Array.from(document.querySelectorAll(".mermaid-enhanced"));
  for (const node of mermaidNodes) {
    node.scrollIntoView({ block: "center" });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const hasRenderedSvg = Boolean(
        node.querySelector(
          "svg.flowchart, svg[aria-roledescription='sequence'], svg[aria-roledescription='flowchart-v2']"
        )
      );
      const stillLoading = /loading diagram/i.test(node.textContent || "");
      if (hasRenderedSvg || !stillLoading) {
        break;
      }
      await wait(450);
    }
  }

  window.scrollTo(0, 0);

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const placeholders = Array.from(document.querySelectorAll(".mermaid-enhanced")).filter((node) =>
      /loading diagram/i.test(node.textContent || "")
    ).length;
    const rendered = document.querySelectorAll(
      ".mermaid-enhanced svg, svg.flowchart, svg[aria-roledescription='sequence'], svg[aria-roledescription='flowchart-v2']"
    ).length;

    if (placeholders === 0 || rendered > 0) {
      await wait(300);
    } else {
      await wait(500);
    }
  }

  window.scrollTo(0, 0);

  return {
    finalUrl: location.href,
    html: document.documentElement.outerHTML
  };
}

function extractLinks(html, baseUrl) {
  const pageUrl = new URL(baseUrl);
  const links = new Set();
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*["']([^"'#]+)["'][^>]*>/gi;

  for (const match of html.matchAll(anchorRegex)) {
    const resolved = safeResolveUrl(match[1], baseUrl);
    if (!resolved) {
      continue;
    }

    const resolvedUrl = new URL(resolved);
    if (resolvedUrl.origin !== pageUrl.origin) {
      continue;
    }

    if (!looksLikeHtmlRoute(resolvedUrl)) {
      continue;
    }

    links.add(normalizePageUrl(resolvedUrl.toString()));
  }

  return [...links];
}

function extractAssets(html, baseUrl) {
  const pageUrl = new URL(baseUrl);
  const assets = new Set();
  const patterns = [
    /<(?:img|script)\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi,
    /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi,
    /url\(\s*["']?([^)"']+)["']?\s*\)/gi,
    /<(?:source|video|audio)\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi
  ];

  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const resolved = safeResolveUrl(match[1], baseUrl);
      if (!resolved) {
        continue;
      }

      const resolvedUrl = new URL(resolved);
      if (resolvedUrl.origin !== pageUrl.origin) {
        continue;
      }

      if (looksLikeHtmlRoute(resolvedUrl)) {
        continue;
      }

      resolvedUrl.hash = "";
      assets.add(resolvedUrl.toString());
    }
  }

  return [...assets];
}

function rewriteHtmlReferences(html, baseUrl, currentOfflinePath) {
  const base = new URL(baseUrl);
  return html
    .replace(
      /(<a\b[^>]*\bhref\s*=\s*["'])([^"'#]+)(["'][^>]*>)/gi,
      (full, prefix, urlPart, suffix) => {
        const resolved = safeResolveUrl(urlPart, baseUrl);
        if (!resolved) {
          return full;
        }

        const target = new URL(resolved);
        if (target.origin !== base.origin || !looksLikeHtmlRoute(target)) {
          return full;
        }

        return `${prefix}${buildRelativeReference(
          currentOfflinePath,
          toOfflineHtmlPath(target)
        )}${suffix}`;
      }
    )
    .replace(
      /(\b(?:src|href)=["'])([^"']+)(["'])/gi,
      (full, prefix, urlPart, suffix) => {
        const resolved = safeResolveUrl(urlPart, baseUrl);
        if (!resolved) {
          return full;
        }

        const target = new URL(resolved);
        if (target.origin !== base.origin || looksLikeHtmlRoute(target)) {
          return full;
        }

        return `${prefix}${buildRelativeReference(
          currentOfflinePath,
          toAssetPath(target)
        )}${suffix}`;
      }
    )
    .replace(/url\(\s*["']?([^)"']+)["']?\s*\)/gi, (full, urlPart) => {
      const resolved = safeResolveUrl(urlPart, baseUrl);
      if (!resolved) {
        return full;
      }

      const target = new URL(resolved);
      if (target.origin !== base.origin || looksLikeHtmlRoute(target)) {
        return full;
      }

      return `url("${buildRelativeReference(currentOfflinePath, toAssetPath(target))}")`;
    });
}

async function downloadAsset(assetUrl, rootFolder) {
  const response = await fetch(assetUrl, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/html")) {
    throw new Error(`Expected asset but got HTML (${response.status})`);
  }

  const blob = await response.blob();
  const dataUrl = await blobToDataUrl(blob);
  const filename = `${rootFolder}/${toAssetPath(new URL(response.url || assetUrl), contentType)}`;

  await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: false,
    conflictAction: "overwrite"
  });
}

async function downloadTextFile(filename, text, mimeType) {
  const dataUrl = `data:${mimeType},${encodeURIComponent(text)}`;
  await chrome.downloads.download({
    url: dataUrl,
    filename,
    saveAs: false,
    conflictAction: "overwrite"
  });
}

function buildSummary({ startUrl, downloadedPages, assetCount, errors }) {
  return [
    `Offline Site Downloader report`,
    `Start URL: ${startUrl}`,
    `Saved at: ${new Date().toISOString()}`,
    `Pages downloaded: ${downloadedPages.length}`,
    `Assets downloaded: ${assetCount}`,
    "",
    "Pages:",
    ...downloadedPages.map((url) => `- ${url}`),
    "",
    "Errors:",
    ...(errors.length > 0 ? errors.map((item) => `- ${item}`) : ["- None"])
  ].join("\n");
}

function buildStitchedPageEntry(html, finalPageUrl, pagePath) {
  const rewrittenForStitch = rewriteHtmlReferences(html, finalPageUrl, "stitched-site.html");

  return {
    url: finalPageUrl,
    sourcePath: pagePath,
    sectionId: buildSectionId(finalPageUrl),
    title: extractStitchedTitle(rewrittenForStitch, finalPageUrl),
    content: extractStitchableContent(rewrittenForStitch, html)
  };
}

function buildStitchedHtmlDocument(startUrl, pages, options = {}) {
  const pageHrefToSection = new Map(
    pages.map((page) => [page.sourcePath, page.sectionId])
  );
  const mermaidScriptTag = options.mermaidScriptPath
    ? `    <script src="${escapeAttribute(options.mermaidScriptPath)}"></script>`
    : "";
  const mermaidBootScript = options.mermaidScriptPath
    ? `
    <script>
      document.addEventListener("DOMContentLoaded", async () => {
        if (!window.mermaid) {
          return;
        }

        try {
          window.mermaid.initialize({
            startOnLoad: false,
            securityLevel: "loose",
            theme: "default"
          });
        } catch (error) {
          console.warn("Mermaid init failed", error);
          return;
        }

        const blocks = Array.from(document.querySelectorAll(".mermaid-recovered"));
        for (const block of blocks) {
          const sourceNode = block.querySelector(".mermaid-source");
          const targetNode = block.querySelector(".mermaid-render-target");
          if (!sourceNode || !targetNode) {
            continue;
          }

          const source = sourceNode.textContent || "";
          if (!source.trim()) {
            continue;
          }

          try {
            const renderId = "offline-mermaid-" + Math.random().toString(36).slice(2);
            const result = await window.mermaid.render(renderId, source);
            targetNode.innerHTML = result.svg;
            block.classList.add("is-rendered");
          } catch (error) {
            console.warn("Mermaid render failed", error);
          }
        }
      });
    </script>`
    : "";

  const tocItems = pages
    .map(
      (page) =>
        `<li><a href="#${escapeAttribute(page.sectionId)}">${escapeHtml(page.title)}</a></li>`
    )
    .join("");

  const sections = pages
    .map((page) => {
      const content = relinkStitchedPageReferences(page.content, pageHrefToSection);
      return `
        <section id="${escapeAttribute(page.sectionId)}" class="page-section">
          <header class="page-header">
            <h2>${escapeHtml(page.title)}</h2>
            <p class="page-meta">
              <a href="${escapeAttribute(page.sourcePath)}">offline page</a>
              <span>•</span>
              <a href="${escapeAttribute(page.url)}">${escapeHtml(page.url)}</a>
            </p>
          </header>
          <div class="page-content">${content}</div>
        </section>
      `;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Stitched Mirror - ${escapeHtml(startUrl.hostname)}</title>
    <style>
      :root {
        color-scheme: light;
        --bg: #f5f1e8;
        --panel: #fffdf8;
        --text: #172033;
        --muted: #6b7280;
        --border: #ddd3c0;
        --accent: #0f766e;
      }

      * {
        box-sizing: border-box;
      }

      html {
        scroll-behavior: smooth;
      }

      body {
        margin: 0;
        padding: 24px 24px 24px 372px;
        overflow-x: hidden;
        font-family: Georgia, "Times New Roman", serif;
        color: var(--text);
        background:
          radial-gradient(circle at top right, rgba(15, 118, 110, 0.14), transparent 28%),
          linear-gradient(180deg, #faf7f0 0%, var(--bg) 100%);
      }

      .sidebar {
        position: fixed;
        top: 24px;
        left: 24px;
        height: calc(100vh - 48px);
        max-height: calc(100vh - 48px);
        width: 300px;
        overflow: auto;
        overscroll-behavior: contain;
        padding: 20px;
        border: 1px solid var(--border);
        border-radius: 18px;
        background: rgba(255, 253, 248, 0.97);
        box-shadow: 0 16px 32px rgba(23, 32, 51, 0.08);
        z-index: 10;
      }

      .sidebar h1 {
        margin: 0 0 8px;
        font-size: 1.45rem;
        line-height: 1.1;
      }

      .sidebar p {
        margin: 0 0 16px;
        color: var(--muted);
      }

      .sidebar ul {
        margin: 0;
        padding-left: 18px;
      }

      .sidebar li + li {
        margin-top: 8px;
      }

      .sidebar a,
      .page-meta a {
        color: var(--accent);
      }

      .content {
        width: min(1040px, calc(100vw - 420px));
        max-width: 100%;
        margin: 0 auto;
        padding: 0;
        min-width: 0;
        overflow-x: hidden;
      }

      .page-section {
        margin-bottom: 24px;
        padding: 24px;
        border: 1px solid var(--border);
        border-radius: 18px;
        background: rgba(255, 253, 248, 0.95);
        overflow: hidden;
      }

      .page-header {
        margin-bottom: 18px;
        padding-bottom: 14px;
        border-bottom: 1px solid var(--border);
      }

      .page-header h2 {
        margin: 0 0 8px;
      }

      .page-meta {
        margin: 0;
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        color: var(--muted);
        font-size: 0.92rem;
      }

      .page-content {
        min-width: 0;
        overflow-x: hidden;
      }

      .page-content > * {
        max-width: 100%;
      }

      .page-content img,
      .page-content video,
      .page-content iframe {
        max-width: 100%;
      }

      .page-content .mermaid-enhanced {
        margin: 24px 0;
        overflow: auto;
        max-width: 100%;
        border: 1px solid var(--border);
        border-radius: 18px;
        background: linear-gradient(180deg, #f7fafc 0%, #eef4ff 100%);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
      }

      .page-content .mermaid-stage {
        height: auto !important;
        min-height: 0 !important;
      }

      .page-content .mermaid-enhanced button {
        display: none !important;
      }

      .page-content .mermaid-enhanced .react-transform-wrapper,
      .page-content .mermaid-enhanced .react-transform-component {
        width: max-content !important;
        height: auto !important;
        min-width: max-content !important;
        min-height: 0 !important;
        transform: none !important;
        cursor: default !important;
        margin: 0 auto;
      }

      .page-content .mermaid-enhanced svg,
      .page-content svg.flowchart {
        display: block;
        width: auto !important;
        height: auto !important;
        max-width: 100% !important;
      }

      .page-content .mermaid-recovered {
        padding: 16px;
      }

      .page-content .mermaid-render-target {
        overflow: auto;
      }

      .page-content .mermaid-recovered.is-rendered .mermaid-source {
        display: none;
      }

      .page-content .mermaid-source {
        margin: 0;
        white-space: pre-wrap;
        font: 13px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        color: #183153;
      }

      .page-content table {
        display: table;
        width: max-content;
        min-width: 100%;
        border-collapse: collapse;
        table-layout: auto;
      }

      .page-content th,
      .page-content td {
        padding: 10px 12px;
        vertical-align: top;
        border: 1px solid rgba(23, 32, 51, 0.14);
      }

      .page-content thead th {
        background: rgba(15, 118, 110, 0.08);
      }

      .page-content .x\\:overflow-x-auto,
      .page-content .nextra-scrollbar,
      .page-content .table-container,
      .page-content pre,
      .page-content .nextra-code {
        overflow-x: auto;
        max-width: 100%;
      }

      @media (max-width: 960px) {
        body {
          padding: 0;
        }

        .sidebar {
          position: static;
          width: auto;
          margin: 16px;
        }

        .content {
          width: auto;
          margin-left: 0;
          padding: 16px;
        }
      }
    </style>
  </head>
  <body>
    <aside class="sidebar">
      <h1>Stitched Site</h1>
      <p>${escapeHtml(startUrl.toString())}</p>
      <ul>${tocItems}</ul>
    </aside>
    <main class="content">${sections}</main>
${mermaidScriptTag}
${mermaidBootScript}
  </body>
</html>`;
}

function updateJobProgress(partial) {
  if (!state.activeJob) {
    return;
  }

  state.activeJob = {
    ...state.activeJob,
    ...partial
  };
}

function buildRootFolderName(startUrl) {
  const slug = startUrl.hostname.replace(/[^a-z0-9.-]/gi, "_");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `offline-site-downloader/${slug}-${timestamp}`;
}

function toOfflineHtmlPath(url) {
  const trimmedPath = url.pathname.replace(/\/+$/, "");
  const cleanPath = trimmedPath === "" || trimmedPath === "/index" ? "/index" : trimmedPath;
  if (cleanPath === "/index") {
    return "pages/index.html";
  }
  const segments = cleanPath
    .split("/")
    .filter(Boolean)
    .map((segment) => sanitizePathSegment(segment));

  const lastSegment = segments[segments.length - 1] || "index";
  const hasHtmlExtension = /\.html?$/i.test(lastSegment);

  if (hasHtmlExtension) {
    return `pages/${segments.join("/")}`;
  }

  return `pages/${segments.join("/")}/index.html`;
}

function toAssetPath(url, contentType = "") {
  const pathPart = url.pathname === "/" ? "/index" : url.pathname;
  const segments = pathPart
    .split("/")
    .filter(Boolean)
    .map((segment) => sanitizePathSegment(segment));
  let filename = segments.join("/") || "index";
  if (!/\.[a-z0-9]+$/i.test(filename)) {
    const extension = extensionFromContentType(contentType);
    if (extension) {
      filename = `${filename}.${extension}`;
    }
  }
  const querySuffix = url.search ? `__${sanitizePathSegment(url.search.slice(1))}` : "";
  return `assets/${filename}${querySuffix}`;
}

function buildRelativeReference(fromPath, toPath) {
  const fromParts = fromPath.split("/").filter(Boolean);
  fromParts.pop();
  const toParts = toPath.split("/").filter(Boolean);

  let sharedIndex = 0;
  while (
    sharedIndex < fromParts.length &&
    sharedIndex < toParts.length &&
    fromParts[sharedIndex] === toParts[sharedIndex]
  ) {
    sharedIndex += 1;
  }

  const upward = new Array(fromParts.length - sharedIndex).fill("..");
  const downward = toParts.slice(sharedIndex);
  return [...upward, ...downward].join("/") || ".";
}

function looksLikeHtmlRoute(url) {
  const pathname = url.pathname.toLowerCase();
  if (pathname.endsWith("/")) {
    return true;
  }

  const extensionMatch = pathname.match(/\.([a-z0-9]+)$/i);
  if (!extensionMatch) {
    return true;
  }

  return ["html", "htm", "php", "asp", "aspx", "jsp"].includes(extensionMatch[1]);
}

function safeResolveUrl(candidate, baseUrl) {
  if (!candidate || candidate.startsWith("data:") || candidate.startsWith("javascript:")) {
    return null;
  }

  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return null;
  }
}

function normalizePageUrl(url) {
  const normalized = new URL(url);
  normalized.hash = "";

  if (normalized.pathname === "/index" || normalized.pathname === "/index.html") {
    normalized.pathname = "/";
  }

  return normalized.toString();
}

function buildSectionId(url) {
  const parsed = new URL(url);
  const path = parsed.pathname === "/" ? "home" : parsed.pathname.replace(/^\/+|\/+$/g, "");
  const section = path.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
  return section || "home";
}

function sanitizePathSegment(input) {
  return input.replace(/[^a-z0-9._-]+/gi, "_").replace(/^_+|_+$/g, "") || "index";
}

function extractStitchedTitle(html, fallbackUrl) {
  const headingMatch = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (headingMatch) {
    const heading = decodeHtmlEntities(stripTags(headingMatch[1])).trim();
    if (heading) {
      return heading;
    }
  }

  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const title = decodeHtmlEntities(stripTags(titleMatch[1])).trim();
    if (title) {
      return title;
    }
  }

  return new URL(fallbackUrl).pathname || fallbackUrl;
}

function extractStitchableContent(html, sourceHtml = "") {
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const fragment = articleMatch?.[1] || mainMatch?.[1] || bodyMatch?.[1] || html;
  const normalized = recoverEmbeddedDiagramSources(normalizeEmbeddedDiagrams(fragment), sourceHtml);
  const { protectedHtml, restore } = protectSvgBlocks(normalized);

  const stripped = protectedHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, "")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, "")
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, "")
    .replace(/<div\b[^>]*>\s*Loading diagram…\s*<\/div>/gi, "")
    .replace(/<div\b[^>]*>\s*Loading diagram\.\.\.\s*<\/div>/gi, "")
    .trim();

  return restore(stripped);
}

function normalizeEmbeddedDiagrams(html) {
  return html
    .replace(
      /<div class="absolute top-4 right-4[\s\S]*?<\/div>\s*(?=<div class="react-transform-wrapper)/gi,
      ""
    )
    .replace(
      /<div class="absolute bottom-4 left-1\/2[\s\S]*?<\/div>\s*(?=<\/div>\s*<\/div>)/gi,
      ""
    )
    .replace(
      /<div class="relative w-full bg-background transition-all duration-300 h-\[600px\]" style="height:\s*600px;">/gi,
      '<div class="relative mermaid-stage" style="height:auto; min-height:0;">'
    )
    .replace(
      /<div class="react-transform-wrapper[^"]*" style="[^"]*cursor:\s*grab;?[^"]*">/gi,
      '<div class="react-transform-wrapper" style="width:100%; height:auto; cursor:default; overflow:auto;">'
    )
    .replace(
      /<div class="react-transform-component[^"]*" style="[^"]*transform:\s*[^";]+;?[^"]*">/gi,
      '<div class="react-transform-component" style="min-width:max-content; min-height:0; transform:none;">'
    );
}

function protectSvgBlocks(html) {
  const svgBlocks = [];
  const protectedHtml = html.replace(/<svg\b[\s\S]*?<\/svg>/gi, (match) => {
    const token = `__OFFLINE_SVG_BLOCK_${svgBlocks.length}__`;
    svgBlocks.push(match);
    return token;
  });

  return {
    protectedHtml,
    restore(value) {
      return value.replace(/__OFFLINE_SVG_BLOCK_(\d+)__/g, (_, index) => svgBlocks[Number(index)] || "");
    }
  };
}

function recoverEmbeddedDiagramSources(html, sourceHtml) {
  const charts = extractMermaidCharts(sourceHtml);
  if (charts.length === 0) {
    return html;
  }

  let chartIndex = 0;
  return replaceMermaidBlocks(html, (block) => {
      if (/<svg\b/i.test(block)) {
        return block;
      }

      const chart = charts[chartIndex];
      if (!chart) {
        return block;
      }

      chartIndex += 1;
      return `
        <div class="mermaid-enhanced mermaid-recovered-shell">
          <div class="mermaid-recovered" data-diagram-format="mermaid">
            <pre class="mermaid-source">${escapeHtml(chart)}</pre>
            <div class="mermaid-render-target"></div>
          </div>
        </div>
      `;
    });
}

function replaceMermaidBlocks(html, replacer) {
  const marker = '<div class="mermaid-enhanced';
  let cursor = 0;
  let output = "";

  while (cursor < html.length) {
    const start = html.indexOf(marker, cursor);
    if (start === -1) {
      output += html.slice(cursor);
      break;
    }

    output += html.slice(cursor, start);
    const end = findBalancedDivEnd(html, start);
    if (end === -1) {
      output += html.slice(start);
      break;
    }

    const block = html.slice(start, end);
    output += replacer(block);
    cursor = end;
  }

  return output;
}

function findBalancedDivEnd(html, startIndex) {
  const tagPattern = /<\/?div\b[^>]*>/gi;
  tagPattern.lastIndex = startIndex;
  let depth = 0;

  for (const match of html.matchAll(tagPattern)) {
    if (match.index < startIndex) {
      continue;
    }

    const tag = match[0];
    if (tag.startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return match.index + tag.length;
      }
      continue;
    }

    depth += 1;
  }

  return -1;
}

function extractMermaidCharts(sourceHtml) {
  if (!sourceHtml) {
    return [];
  }

  const charts = [];
  const seenCharts = new Set();
  const addChart = (rawChart) => {
    const decoded = decodeFlightString(rawChart);
    if (
      !decoded ||
      !/(?:sequenceDiagram|flowchart|graph\s+(?:TD|LR|RL|BT)|classDiagram|erDiagram|stateDiagram|journey|gitGraph|%%\{init:)/.test(
        decoded
      )
    ) {
      return;
    }

    if (seenCharts.has(decoded)) {
      return;
    }

    seenCharts.add(decoded);
    charts.push(decoded);
  };

  for (const match of sourceHtml.matchAll(/\\"chart\\":\\"((?:[^"\\]|\\.)*)\\"/g)) {
    const rawChart = match[1];
    if (!rawChart || rawChart.startsWith("$")) {
      continue;
    }
    addChart(rawChart);
  }

  for (const match of sourceHtml.matchAll(/"chart":"((?:[^"\\]|\\.)*)"/g)) {
    const rawChart = match[1];
    if (!rawChart || rawChart.startsWith("$")) {
      continue;
    }
    addChart(rawChart);
  }

  const chartRefs = [];
  for (const match of sourceHtml.matchAll(/\\"chart\\":\\"\$([A-Za-z0-9]+)\\"/g)) {
    chartRefs.push(match[1]);
  }

  for (const match of sourceHtml.matchAll(/\{"chart":"\$([A-Za-z0-9]+)"\}/g)) {
    chartRefs.push(match[1]);
  }

  for (const ref of new Set(chartRefs)) {
    const referencedChart = extractReferencedChart(sourceHtml, ref);
    if (!referencedChart) {
      continue;
    }

    addChart(referencedChart);
  }

  return charts;
}

function extractReferencedChart(sourceHtml, ref) {
  const marker = `${ref}:T`;
  const markerIndex = sourceHtml.indexOf(marker);
  if (markerIndex === -1) {
    return "";
  }

  const pushPrefix = 'push([1,"';
  const firstPushIndex = sourceHtml.indexOf(pushPrefix, markerIndex);
  if (firstPushIndex === -1) {
    return "";
  }

  const chartStart = firstPushIndex + pushPrefix.length;
  const chartEnd = findEscapedStringEnd(sourceHtml, chartStart);
  if (chartEnd === -1) {
    return "";
  }

  return sourceHtml.slice(chartStart, chartEnd);
}

function findEscapedStringEnd(value, startIndex) {
  let escaped = false;

  for (let index = startIndex; index < value.length; index += 1) {
    const char = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (char === "\"") {
      return index;
    }
  }

  return -1;
}

function decodeFlightString(value) {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return value
      .replace(/\\\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\u003c/g, "<")
      .replace(/\\u003e/g, ">")
      .replace(/\\"/g, "\"");
  }
}

async function ensureMermaidAsset(rootFolder) {
  const response = await fetch("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js", {
    redirect: "follow"
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const text = await response.text();
  const assetPath = `${rootFolder}/assets/vendor/mermaid.min.js`;
  await downloadTextFile(assetPath, text, "text/javascript;charset=utf-8");
  return "assets/vendor/mermaid.min.js";
}

function relinkStitchedPageReferences(html, pageHrefToSection) {
  return html.replace(/(<a\b[^>]*\bhref\s*=\s*["'])([^"']+)(["'][^>]*>)/gi, (full, prefix, href, suffix) => {
    const sectionId = pageHrefToSection.get(href);
    if (!sectionId) {
      return full;
    }

    return `${prefix}#${sectionId}${suffix}`;
  });
}

function stripTags(value) {
  return value.replace(/<[^>]+>/g, " ");
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'");
}

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/"/g, "&quot;");
}

function extensionFromContentType(contentType) {
  const mime = contentType.split(";")[0].trim();
  const mapping = {
    "application/javascript": "js",
    "application/json": "json",
    "application/xml": "xml",
    "font/otf": "otf",
    "font/ttf": "ttf",
    "font/woff": "woff",
    "font/woff2": "woff2",
    "image/avif": "avif",
    "image/gif": "gif",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/svg+xml": "svg",
    "image/webp": "webp",
    "text/css": "css",
    "text/javascript": "js",
    "text/plain": "txt"
  };

  return mapping[mime] || "";
}

function buildSafeFilename(hostname, pathname) {
  const base = `${hostname}${pathname}`.replace(/[^a-z0-9._-]+/gi, "_");
  return base.replace(/^_+|_+$/g, "") || "page";
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    return fallback;
  }

  return Math.min(Math.max(parsed, min), max);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("Failed to read blob."));
    reader.readAsDataURL(blob);
  });
}
