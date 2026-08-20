(() => {
  "use strict";

  const PANEL_ID = "github-username-availability-checker";
  const MAX_CANDIDATES = 150;
  const MIN_DELAY_MS = 900;
  const MAX_CONSECUTIVE_UNKNOWN = 3;

  function getChecker() {
    return document.querySelector('auto-check[src^="/account/rename_check"]');
  }

  function getConfiguration() {
    const checker = getChecker();
    const csrf = checker?.querySelector("[data-csrf]")?.value;
    const endpoint = checker?.getAttribute("src");
    if (!checker || !csrf || !endpoint) return null;
    return { csrf, endpoint };
  }

  function parseCandidates(value) {
    return [...new Set(
      value
        .split(/[\s,]+/)
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean)
    )];
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function checkName(name, config, signal) {
    const body = new URLSearchParams({
      value: name,
      authenticity_token: config.csrf
    });

    const response = await fetch(config.endpoint, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "Accept": "text/html, */*; q=0.1",
        "X-Requested-With": "XMLHttpRequest"
      },
      signal,
      body
    });

    if (response.status === 200) return { name, status: "available" };
    if (response.status === 422) return { name, status: "unavailable", detail: "GitHub rejected this username" };
    return { name, status: "unknown", detail: `HTTP ${response.status}` };
  }

  function downloadResults(results) {
    const heading = "username,status,detail";
    const rows = results.map(({ name, status, detail = "" }) =>
      [name, status, detail].map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(",")
    );
    const blob = new Blob([[heading, ...rows].join("\n") + "\n"], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "github-username-availability.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function renderResults(results, output) {
    const counts = results.reduce((acc, result) => {
      acc[result.status] += 1;
      return acc;
    }, { available: 0, unavailable: 0, unknown: 0 });

    const available = results.filter((result) => result.status === "available").map((result) => result.name);
    const unknown = results.filter((result) => result.status === "unknown");
    output.replaceChildren();

    const summary = document.createElement("p");
    summary.className = "guc-summary";
    summary.textContent = `Available: ${counts.available} · Unavailable: ${counts.unavailable} · Unknown: ${counts.unknown}`;
    output.append(summary);

    if (available.length) {
      const label = document.createElement("p");
      label.className = "guc-available-label";
      label.textContent = "Available candidates";
      const list = document.createElement("code");
      list.className = "guc-available-list";
      list.textContent = available.join("\n");
      output.append(label, list);
    }

    if (unknown.length) {
      const detail = document.createElement("p");
      detail.className = "guc-error-detail";
      detail.textContent = `Unknown results: ${unknown.map(({ name, detail: reason }) => `${name} (${reason})`).join(", ")}`;
      output.append(detail);
    }
  }

  function createPanel() {
    if (document.getElementById(PANEL_ID)) return;
    document.getElementById("guc-launcher")?.remove();

    const panel = document.createElement("section");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <header>
        <strong>Username availability checker</strong>
        <button type="button" class="guc-close" aria-label="Close checker">×</button>
      </header>
      <p class="guc-help">Paste usernames, then check them one at a time. This never submits the rename form.</p>
      <label class="guc-label" for="guc-input">Username candidates</label>
      <textarea id="guc-input" class="guc-input" rows="7" placeholder="06\n0y\nexample-name"></textarea>
      <div class="guc-actions">
        <button type="button" class="guc-check">Check candidates</button>
        <button type="button" class="guc-download" disabled>Download CSV</button>
      </div>
      <p class="guc-status" aria-live="polite"></p>
      <div class="guc-results"></div>
    `;

    const input = panel.querySelector(".guc-input");
    const checkButton = panel.querySelector(".guc-check");
    const downloadButton = panel.querySelector(".guc-download");
    const status = panel.querySelector(".guc-status");
    const output = panel.querySelector(".guc-results");
    let results = [];
    let runController = null;
    let closed = false;

    function closePanel() {
      closed = true;
      runController?.abort();
      panel.remove();
      if (location.pathname === "/settings/admin") addLauncher();
    }

    panel.addEventListener("guc-close", closePanel, { once: true });
    panel.querySelector(".guc-close").addEventListener("click", closePanel);
    downloadButton.addEventListener("click", () => downloadResults(results));

    checkButton.addEventListener("click", async () => {
      const config = getConfiguration();
      const candidates = parseCandidates(input.value);
      if (!config) {
        status.textContent = "Open Change username, then choose “I understand, let’s change my username” first.";
        return;
      }
      if (!candidates.length) {
        status.textContent = "Paste at least one candidate.";
        return;
      }
      if (candidates.length > MAX_CANDIDATES) {
        status.textContent = `Check at most ${MAX_CANDIDATES} candidates per batch.`;
        return;
      }

      checkButton.disabled = true;
      downloadButton.disabled = true;
      results = [];
      output.replaceChildren();
      let consecutiveUnknown = 0;
      const controller = new AbortController();
      runController = controller;
      try {
        for (const [index, name] of candidates.entries()) {
          if (closed || controller.signal.aborted) break;
          status.textContent = `Checking ${index + 1} of ${candidates.length}: ${name}`;
          try {
            results.push(await checkName(name, config, controller.signal));
          } catch (error) {
            if (error?.name === "AbortError") break;
            results.push({ name, status: "unknown", detail: error instanceof Error ? error.message : "Request failed" });
          }

          if (closed || controller.signal.aborted) break;
          consecutiveUnknown = results.at(-1).status === "unknown" ? consecutiveUnknown + 1 : 0;
          if (consecutiveUnknown >= MAX_CONSECUTIVE_UNKNOWN) {
            status.textContent = "Stopped after repeated request failures. Refresh GitHub and try again later.";
            break;
          }
          if (index < candidates.length - 1) await sleep(MIN_DELAY_MS);
        }
        if (closed || controller.signal.aborted) return;
        if (results.length === candidates.length) {
          status.textContent = `Finished checking ${results.length} candidate${results.length === 1 ? "" : "s"}.`;
        }
        renderResults(results, output);
        downloadButton.disabled = false;
      } finally {
        if (runController === controller) runController = null;
        checkButton.disabled = false;
      }
    });

    document.body.append(panel);
  }

  function addLauncher() {
    if (document.getElementById("guc-launcher") || document.getElementById(PANEL_ID)) return;
    const launcher = document.createElement("button");
    launcher.id = "guc-launcher";
    launcher.type = "button";
    launcher.textContent = "Check usernames";
    launcher.addEventListener("click", createPanel);
    document.body.append(launcher);
  }

  function reconcileUi() {
    if (location.pathname === "/settings/admin") {
      addLauncher();
      return;
    }

    document.getElementById("guc-launcher")?.remove();
    document.getElementById(PANEL_ID)?.dispatchEvent(new Event("guc-close"));
  }

  reconcileUi();
  new MutationObserver(reconcileUi).observe(document.documentElement, { childList: true, subtree: true });
})();
