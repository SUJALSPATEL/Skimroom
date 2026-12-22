"use strict";

const state = {
  tab: "overview",
  range: "24h",
  activityFilters: { provider: "", strategy: "", outcome: "" },
  activityOffset: 0,
  activityLimit: 25,
  storageOffset: 0,
  storageLimit: 25,
};

const content = document.getElementById("content");
const lastUpdatedEl = document.getElementById("last-updated");

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatPercent(ratio) {
  if (ratio === undefined || ratio === null || Number.isNaN(ratio)) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

async function apiGet(path, params) {
  const url = new URL(`/api/v1${path}`, window.location.origin);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") url.searchParams.set(key, value);
    }
  }
  const res = await fetch(url.toString(), { headers: { accept: "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
  }
  return body;
}

function sparkline(buckets, key, color) {
  if (!buckets.length) {
    return '<div class="empty-state">No activity recorded yet for this range.</div>';
  }
  const width = 600;
  const height = 120;
  const values = buckets.map((b) => b[key]);
  const max = Math.max(1, ...values);
  const stepX = width / Math.max(1, buckets.length - 1);
  const points = values
    .map(
      (v, i) => `${(i * stepX).toFixed(1)},${(height - (v / max) * height).toFixed(1)}`,
    )
    .join(" ");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(key)} over time">
    <polyline fill="none" stroke="${color}" stroke-width="2" points="${points}" />
  </svg>`;
}

function barChart(entries, color) {
  const items = Object.entries(entries || {});
  if (!items.length) {
    return '<div class="empty-state">No data yet.</div>';
  }
  const max = Math.max(1, ...items.map(([, v]) => v));
  return `<div style="display:flex;flex-direction:column;gap:8px">${items
    .map(
      ([label, value]) => `
      <div style="display:flex;align-items:center;gap:8px;font-size:12px">
        <div style="width:90px;color:var(--text-muted);flex-shrink:0">${escapeHtml(label)}</div>
        <div style="flex:1;background:var(--bg-elevated);border-radius:4px;overflow:hidden;height:14px">
          <div style="width:${(value / max) * 100}%;background:${color};height:100%"></div>
        </div>
        <div style="width:36px;text-align:right;font-variant-numeric:tabular-nums">${value}</div>
      </div>`,
    )
    .join("")}</div>`;
}

async function renderOverview() {
  content.innerHTML = `<div id="overview-body">Loading…</div>`;
  try {
    const [overview, series, storage] = await Promise.all([
      apiGet("/overview", { range: state.range }),
      apiGet("/timeseries", { range: state.range }),
      apiGet("/storage"),
    ]);
    const m = overview.metrics;
    const storageInfo = storage.storage;
    document.getElementById("overview-body").innerHTML = `
      <div class="section-header">
        <h2>Overview</h2>
        <select class="range-select" id="range-select">
          ${["1h", "24h", "7d", "all"].map((r) => `<option value="${r}" ${r === state.range ? "selected" : ""}>${r === "all" ? "All time" : "Last " + r}</option>`).join("")}
        </select>
      </div>

      <div class="health-row">
        <span class="chip"><span class="dot good"></span>Dashboard running</span>
        <span class="chip"><span class="dot ${overview.eventsConfigured ? "good" : "warn"}"></span>${overview.eventsConfigured ? "Event journal connected" : "No durable storage configured — activity is not tracked across processes"}</span>
        <span class="chip"><span class="dot ${storageInfo.configured ? "good" : "warn"}"></span>${storageInfo.configured ? "Durable storage configured" : "Durable storage not configured"}</span>
      </div>

      <div class="metric-grid">
        <div class="metric-card">
          <div class="metric-label">Requests processed</div>
          <div class="metric-value">${m.totalRequests}</div>
          <div class="metric-sub">${
            Object.entries(m.requestsByProvider)
              .map(([p, c]) => `${p}: ${c}`)
              .join(" · ") || "no activity"
          }</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Outputs optimized</div>
          <div class="metric-value">${m.optimizedCount}</div>
          <div class="metric-sub">${m.skippedCount} skipped · ${m.failedCount} failed</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Bytes saved</div>
          <div class="metric-value">${formatBytes(m.bytesSaved)}</div>
          <div class="metric-sub">${formatPercent(m.savingsRatio)} of optimized input bytes</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Active sessions</div>
          <div class="metric-value">${m.activeSessions.length}</div>
          <div class="metric-sub">observed in this range</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Retained references</div>
          <div class="metric-value">${storageInfo.configured ? storageInfo.entries : "—"}</div>
          <div class="metric-sub">${storageInfo.configured ? formatBytes(storageInfo.bytes) + " retained" : "no durable storage configured"}</div>
        </div>
      </div>

      <div class="chart-grid">
        <div class="card">
          <h3>Optimization activity over time</h3>
          ${sparkline(series.buckets, "requests", "var(--accent)")}
        </div>
        <div class="card">
          <h3>Bytes saved over time</h3>
          ${sparkline(series.buckets, "bytesSaved", "var(--good)")}
        </div>
        <div class="card">
          <h3>Requests by provider</h3>
          ${barChart(m.requestsByProvider, "var(--accent)")}
        </div>
        <div class="card">
          <h3>Strategy usage</h3>
          ${barChart(m.strategyUsage, "var(--good)")}
        </div>
      </div>
    `;
    document.getElementById("range-select").addEventListener("change", (e) => {
      state.range = e.target.value;
      renderOverview();
    });
  } catch (err) {
    document.getElementById("overview-body").innerHTML =
      `<div class="error-state">Failed to load overview: ${escapeHtml(err.message)}</div>`;
  }
}

function outcomeBadge(outcome) {
  return `<span class="badge ${outcome}">${outcome}</span>`;
}

async function renderActivity() {
  content.innerHTML = `<div id="activity-body">Loading…</div>`;
  try {
    const data = await apiGet("/activity", {
      limit: state.activityLimit,
      offset: state.activityOffset,
      provider: state.activityFilters.provider,
      strategy: state.activityFilters.strategy,
      outcome: state.activityFilters.outcome,
    });
    const rows = data.entries;
    document.getElementById("activity-body").innerHTML = `
      <div class="section-header"><h2>Activity</h2></div>
      <div class="filters">
        <select id="f-provider" class="range-select">
          <option value="">All providers</option>
          ${["anthropic", "openai", "gemini"].map((p) => `<option value="${p}" ${state.activityFilters.provider === p ? "selected" : ""}>${p}</option>`).join("")}
        </select>
        <select id="f-strategy" class="range-select">
          <option value="">All strategies</option>
          ${["json-compaction", "log-compaction"].map((s) => `<option value="${s}" ${state.activityFilters.strategy === s ? "selected" : ""}>${s}</option>`).join("")}
        </select>
        <select id="f-outcome" class="range-select">
          <option value="">All outcomes</option>
          ${["observed", "optimized", "skipped", "failed"].map((o) => `<option value="${o}" ${state.activityFilters.outcome === o ? "selected" : ""}>${o}</option>`).join("")}
        </select>
      </div>
      ${
        rows.length === 0
          ? '<div class="empty-state">No activity matches these filters.</div>'
          : `<table class="activity">
        <thead><tr><th>Time</th><th>Provider</th><th>Agent</th><th>Session</th><th>Endpoint</th><th>Outcome</th><th>Strategy</th><th>In</th><th>Out</th><th>Saved</th></tr></thead>
        <tbody>${rows
          .map(
            (e) => `<tr>
          <td>${escapeHtml(formatTime(e.ts))}</td>
          <td>${escapeHtml(e.provider)}</td>
          <td>${escapeHtml(e.agentId ?? "—")}</td>
          <td>${escapeHtml(e.sessionId.slice(0, 8))}</td>
          <td>${escapeHtml(e.endpoint)}</td>
          <td>${outcomeBadge(e.outcome)}${e.skipReason ? ` <span class="muted">(${escapeHtml(e.skipReason)})</span>` : ""}</td>
          <td>${escapeHtml(e.strategy ?? "—")}</td>
          <td>${formatBytes(e.requestBytes)}</td>
          <td>${formatBytes(e.responseBytes)}</td>
          <td>${e.bytesSaved ? formatBytes(e.bytesSaved) : "—"}</td>
        </tr>`,
          )
          .join("")}</tbody>
      </table>`
      }
      <div class="pagination">
        <button class="btn-ghost" id="prev-page" ${state.activityOffset === 0 ? "disabled" : ""}>Previous</button>
        <button class="btn-ghost" id="next-page" ${data.hasMore ? "" : "disabled"}>Next</button>
      </div>
    `;
    document.getElementById("f-provider").addEventListener("change", (e) => {
      state.activityFilters.provider = e.target.value;
      state.activityOffset = 0;
      renderActivity();
    });
    document.getElementById("f-strategy").addEventListener("change", (e) => {
      state.activityFilters.strategy = e.target.value;
      state.activityOffset = 0;
      renderActivity();
    });
    document.getElementById("f-outcome").addEventListener("change", (e) => {
      state.activityFilters.outcome = e.target.value;
      state.activityOffset = 0;
      renderActivity();
    });
    document.getElementById("prev-page").addEventListener("click", () => {
      state.activityOffset = Math.max(0, state.activityOffset - state.activityLimit);
      renderActivity();
    });
    document.getElementById("next-page").addEventListener("click", () => {
      state.activityOffset += state.activityLimit;
      renderActivity();
    });
  } catch (err) {
    document.getElementById("activity-body").innerHTML =
      `<div class="error-state">Failed to load activity: ${escapeHtml(err.message)}</div>`;
  }
}

function boolLabel(value) {
  if (value === "unknown") return '<span class="muted">unknown</span>';
  return value ? "yes" : "no";
}

async function renderIntegrations() {
  content.innerHTML = `<div id="integrations-body">Loading…</div>`;
  try {
    const data = await apiGet("/integrations");
    document.getElementById("integrations-body").innerHTML = `
      <div class="section-header"><h2>Integrations</h2></div>
      <div class="integration-grid">
        ${data.integrations
          .map(
            (i) => `
          <div class="card integration-card">
            <h3>${escapeHtml(i.displayName)}</h3>
            <div class="provider">${escapeHtml(i.providerName)}</div>
            <div class="status-row"><span>Supported</span><span>${boolLabel(i.supported)}</span></div>
            <div class="status-row"><span>CLI installed</span><span>${boolLabel(i.cliInstalled)}</span></div>
            <div class="status-row"><span>Wrapper available</span><span>${boolLabel(i.wrapperAvailable)}</span></div>
            <div class="status-row"><span>Credential configured</span><span>${boolLabel(i.credentialConfigured)}</span></div>
            <div class="status-row"><span>Connectivity verified</span><span>${boolLabel(i.connectivityVerified)}</span></div>
            ${
              i.knownLimitations.length
                ? `<ul class="limitations">${i.knownLimitations.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>`
                : ""
            }
          </div>`,
          )
          .join("")}
      </div>
    `;
  } catch (err) {
    document.getElementById("integrations-body").innerHTML =
      `<div class="error-state">Failed to load integrations: ${escapeHtml(err.message)}</div>`;
  }
}

async function renderStorage() {
  content.innerHTML = `<div id="storage-body">Loading…</div>`;
  try {
    const [storage, refs] = await Promise.all([
      apiGet("/storage"),
      apiGet("/storage/references", {
        limit: state.storageLimit,
        offset: state.storageOffset,
      }),
    ]);
    const s = storage.storage;
    document.getElementById("storage-body").innerHTML = `
      <div class="section-header"><h2>Storage</h2></div>
      ${
        !s.configured
          ? '<div class="empty-state">No durable storage configured. Pass --storage-dir or set SKIMROOM_STORAGE_DIR to a wrapped session to enable the storage explorer.</div>'
          : `
        <div class="metric-grid">
          <div class="metric-card"><div class="metric-label">Backend</div><div class="metric-value" style="font-size:16px">${escapeHtml(s.backend)}</div></div>
          <div class="metric-card"><div class="metric-label">Retained entries</div><div class="metric-value">${s.entries}</div></div>
          <div class="metric-card"><div class="metric-label">Retained bytes</div><div class="metric-value">${formatBytes(s.bytes)}</div></div>
          <div class="metric-card"><div class="metric-label">Directory</div><div class="metric-value" style="font-size:13px;word-break:break-all">${escapeHtml(s.directory ?? "—")}</div></div>
        </div>
        ${
          !s.listingAvailable
            ? '<div class="empty-state">This store does not support reference listing.</div>'
            : refs.entries.length === 0
              ? '<div class="empty-state">No retained references yet.</div>'
              : `<table class="activity">
            <thead><tr><th>Reference</th><th>Bytes</th><th>Stored</th><th>Last accessed</th><th>Expires</th></tr></thead>
            <tbody>${refs.entries
              .map(
                (r) => `<tr>
              <td>${escapeHtml(r.reference)}</td>
              <td>${formatBytes(r.bytes)}</td>
              <td>${escapeHtml(formatTime(new Date(r.storedAt).toISOString()))}</td>
              <td>${r.lastAccessedAt ? escapeHtml(formatTime(new Date(r.lastAccessedAt).toISOString())) : "—"}</td>
              <td>${r.expiresAt ? escapeHtml(formatTime(new Date(r.expiresAt).toISOString())) : "never"}</td>
            </tr>`,
              )
              .join("")}</tbody>
          </table>
          <div class="pagination">
            <button class="btn-ghost" id="storage-prev" ${state.storageOffset === 0 ? "disabled" : ""}>Previous</button>
            <button class="btn-ghost" id="storage-next" ${refs.hasMore ? "" : "disabled"}>Next</button>
          </div>`
        }
      `
      }
    `;
    const prev = document.getElementById("storage-prev");
    const next = document.getElementById("storage-next");
    if (prev)
      prev.addEventListener("click", () => {
        state.storageOffset = Math.max(0, state.storageOffset - state.storageLimit);
        renderStorage();
      });
    if (next)
      next.addEventListener("click", () => {
        state.storageOffset += state.storageLimit;
        renderStorage();
      });
  } catch (err) {
    document.getElementById("storage-body").innerHTML =
      `<div class="error-state">Failed to load storage: ${escapeHtml(err.message)}</div>`;
  }
}

const renderers = {
  overview: renderOverview,
  activity: renderActivity,
  integrations: renderIntegrations,
  storage: renderStorage,
};

async function renderTab() {
  await renderers[state.tab]();
  lastUpdatedEl.textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document
      .querySelectorAll(".tab")
      .forEach((b) => b.setAttribute("aria-selected", "false"));
    btn.setAttribute("aria-selected", "true");
    state.tab = btn.dataset.tab;
    renderTab();
  });
});

document.getElementById("refresh-btn").addEventListener("click", () => renderTab());

renderTab();
setInterval(() => renderTab(), 15000);
