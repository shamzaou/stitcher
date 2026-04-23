const savePageButton = document.getElementById("savePageButton");
const crawlButton = document.getElementById("crawlButton");
const refreshButton = document.getElementById("refreshButton");
const startUrlInput = document.getElementById("startUrl");
const maxPagesInput = document.getElementById("maxPages");
const maxAssetsPerPageInput = document.getElementById("maxAssetsPerPage");
const statusText = document.getElementById("statusText");
const progressPanel = document.getElementById("progressPanel");
const progressLabel = document.getElementById("progressLabel");
const progressMeta = document.getElementById("progressMeta");
const progressPercent = document.getElementById("progressPercent");
const progressBar = document.getElementById("progressBar");
const progressPages = document.getElementById("progressPages");
const progressAssets = document.getElementById("progressAssets");
const progressQueue = document.getElementById("progressQueue");

let statusPollTimer = null;
let busyAction = "";

initialize();

savePageButton.addEventListener("click", () =>
  runAction("save", async () => {
    setStatus("Saving current page...");
    const response = await sendMessage({ type: "save-current-page" });
    renderResponse(response, "Current page saved.");
  })
);

crawlButton.addEventListener("click", () =>
  runAction("crawl", async () => {
    const startUrl = startUrlInput.value.trim();
    if (!startUrl) {
      setStatus("Enter a start URL first.");
      startUrlInput.focus();
      return;
    }

    setStatus("Starting crawl...");

    const response = await sendMessage({
      type: "start-crawl",
      payload: {
        startUrl,
        maxPages: maxPagesInput.value,
        maxAssetsPerPage: maxAssetsPerPageInput.value
      }
    });

    renderResponse(response, "Website mirror started.");
  })
);

refreshButton.addEventListener("click", () => runAction("refresh", refreshStatus));

async function initialize() {
  setBusy("");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url?.startsWith("http")) {
    startUrlInput.value = tab.url;
  }

  await refreshStatus();
  startPolling();
}

async function refreshStatus() {
  const response = await sendMessage({ type: "get-status" });
  if (!response?.ok) {
    renderProgress(null);
    setStatus(response?.error || "Unable to load status.");
    return;
  }

  const activeJob = response.result.activeJob;
  const lastResult = response.result.lastResult;

  if (activeJob) {
    renderProgress(activeJob);
    setStatus(formatJob(activeJob));
    return;
  }

  if (lastResult) {
    renderProgress(lastResult);
    setStatus(formatResult(lastResult));
    return;
  }

  renderProgress(null);
  setStatus("No jobs yet.");
}

function renderResponse(response, successPrefix) {
  if (!response?.ok) {
    renderProgress(null);
    setStatus(response?.error || "Request failed.");
    return;
  }

  const result = response.result;
  renderProgress(result);
  setStatus(`${successPrefix}\n\n${formatResult(result)}`);
}

function formatJob(job) {
  return [
    "Active crawl",
    `Start URL: ${job.startUrl}`,
    `Pages processed: ${job.pagesProcessed}`,
    `Assets downloaded: ${job.assetsDownloaded}`,
    `Queue size: ${job.queueSize}`,
    `Last URL: ${job.lastUrl}`,
    `Errors: ${job.errors?.length || 0}`
  ].join("\n");
}

function formatResult(result) {
  if (result.type === "save-current-page") {
    return [
      "Last action: Save current page",
      `Source URL: ${result.sourceUrl}`,
      `Saved at: ${new Date(result.savedAt).toLocaleString()}`
    ].join("\n");
  }

  if (result.type === "crawl") {
    return [
      "Last action: Mirror website",
      `Start URL: ${result.startUrl}`,
      `Pages downloaded: ${result.pagesDownloaded}`,
      `Assets downloaded: ${result.assetsDownloaded}`,
      `Folder: ${result.folder}`,
      `Errors: ${result.errors.length}`,
      `Saved at: ${new Date(result.savedAt).toLocaleString()}`
    ].join("\n");
  }

  return JSON.stringify(result, null, 2);
}

function setStatus(value) {
  statusText.textContent = value;
}

function startPolling() {
  if (statusPollTimer) {
    window.clearInterval(statusPollTimer);
  }

  statusPollTimer = window.setInterval(() => {
    if (busyAction === "refresh") {
      return;
    }

    refreshStatus().catch(() => {
      // Ignore transient popup polling errors.
    });
  }, 1200);
}

function renderProgress(state) {
  if (!state) {
    progressPanel.hidden = true;
    return;
  }

  progressPanel.hidden = false;

  if (state.type === "crawl" && "pagesProcessed" in state) {
    const maxPages = Math.max(Number(state.maxPages) || 0, 1);
    const pagesProcessed = Math.max(Number(state.pagesProcessed) || 0, 0);
    const percent = clampPercent((pagesProcessed / maxPages) * 100);

    progressLabel.textContent = "Mirror website";
    progressMeta.textContent = `Working toward the ${maxPages}-page crawl limit.`;
    updateProgressBar(percent);
    progressPages.textContent = `${pagesProcessed} / ${maxPages}`;
    progressAssets.textContent = String(state.assetsDownloaded || 0);
    progressQueue.textContent = String(state.queueSize || 0);
    return;
  }

  if (state.type === "crawl") {
    progressLabel.textContent = "Mirror complete";
    progressMeta.textContent = "Saved website mirror and stitched output.";
    updateProgressBar(100);
    progressPages.textContent = `${state.pagesDownloaded || 0} / ${state.pagesDownloaded || 0}`;
    progressAssets.textContent = String(state.assetsDownloaded || 0);
    progressQueue.textContent = "0";
    return;
  }

  if (state.type === "save-current-page") {
    progressLabel.textContent = "Current page saved";
    progressMeta.textContent = "Single-page archive completed.";
    updateProgressBar(100);
    progressPages.textContent = "1 / 1";
    progressAssets.textContent = "—";
    progressQueue.textContent = "0";
    return;
  }

  progressPanel.hidden = true;
}

function updateProgressBar(percent) {
  const normalized = clampPercent(percent);
  progressPercent.textContent = `${normalized}%`;
  progressBar.style.width = `${normalized}%`;
  progressBar.parentElement?.setAttribute("aria-valuenow", String(normalized));
}

function clampPercent(value) {
  const rounded = Math.round(Number(value) || 0);
  return Math.min(Math.max(rounded, 0), 100);
}

async function runAction(action, callback) {
  if (busyAction && busyAction !== action) {
    return;
  }

  setBusy(action);
  try {
    await callback();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(message || "Request failed.");
  } finally {
    setBusy("");
  }
}

function setBusy(action) {
  busyAction = action;

  const isSaving = action === "save";
  const isCrawling = action === "crawl";
  const isRefreshing = action === "refresh";
  const isBusy = Boolean(action);

  savePageButton.disabled = isBusy;
  crawlButton.disabled = isBusy;
  refreshButton.disabled = isBusy;
  startUrlInput.disabled = isBusy;
  maxPagesInput.disabled = isBusy;
  maxAssetsPerPageInput.disabled = isBusy;

  savePageButton.textContent = isSaving ? "Saving..." : "Save current page";
  crawlButton.textContent = isCrawling ? "Starting..." : "Mirror website";
  refreshButton.textContent = isRefreshing ? "Refreshing..." : "Refresh";
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) {
          reject(new Error(runtimeError.message));
          return;
        }

        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });
}
