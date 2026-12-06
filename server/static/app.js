const ARC_LEN = 386;
let currentRange = "24h";
let currentMetric = "power";
let historyCache = { series: [], daily: [] };
let curveChart = null;
let dailyChart = null;

const $ = (id) => document.getElementById(id);

function formatTimeIST(iso) {
  return new Date(iso).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatAxisLabel(iso) {
  const d = new Date(iso);
  if (currentRange === "24h") {
    return formatTimeIST(iso);
  }
  return d.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
  }) + " " + formatTimeIST(iso);
}

function updateLiveUI(payload) {
  const pill = $("livePill");
  const liveText = $("liveText");

  if (!payload.has_data) {
    pill.className = "status-pill offline";
    liveText.textContent = "Waiting for ESP32 data";
    return;
  }

  const d = payload.data;
  $("inverterSerial").textContent = `SN ${d.serial || "—"}`;

  if (payload.online) {
    pill.className = "status-pill online";
    liveText.textContent = `LIVE · ${Math.round(payload.age_seconds)}s ago`;
  } else {
    const mins = Math.round(payload.age_seconds / 60);
    pill.className = "status-pill offline";
    liveText.textContent = mins > 1 ? `Sleeping · ${mins}m ago` : `Offline · ${Math.round(payload.age_seconds)}s ago`;
  }

  const badge = $("invStatusBadge");
  badge.textContent = d.status || "Unknown";
  badge.className = d.status_code >= 3 ? "chip warn" : "chip";

  // Arc Gauge
  const loadPct = Math.max(0, Math.min(100, payload.load_pct || 0));
  $("arcProgress").style.strokeDashoffset = (ARC_LEN * (1 - loadPct / 100)).toFixed(1);
  $("acWatts").textContent = Math.round(d.ac_w).toLocaleString();
  $("loadPct").textContent = `${loadPct.toFixed(1)}%`;
  $("effPct").textContent = payload.efficiency_pct > 0 ? `${payload.efficiency_pct.toFixed(1)}%` : "—";
  $("gridAmpsMini").textContent = `${d.grid_a.toFixed(1)} A`;
  $("lastSync").textContent = formatTimeIST(d.ts);

  // Energy Flow
  $("flowPvWatts").textContent = `${Math.round(d.pv1_w)} W`;
  $("flowPvSub").textContent = `${d.pv1_v.toFixed(1)} V · ${d.pv1_a.toFixed(1)} A`;
  $("flowEff").textContent = payload.efficiency_pct > 0 ? `${payload.efficiency_pct.toFixed(1)} %` : "Idle";
  $("flowTemp").textContent = `Core ${d.temp_c.toFixed(1)} °C`;
  $("flowGridWatts").textContent = `${Math.round(d.ac_w)} W`;
  $("flowGridSub").textContent = `${d.grid_v.toFixed(1)} V · ${d.grid_hz.toFixed(2)} Hz`;

  $("pipeDc").classList.toggle("idle", d.pv1_w < 15);
  $("pipeAc").classList.toggle("idle", d.ac_w < 15);

  // KPI Strip
  $("dailyKwh").textContent = d.daily_kwh.toFixed(1);
  $("totalKwh").textContent = d.total_kwh.toFixed(1);
  $("totalMwh").textContent = `${(d.total_kwh / 1000).toFixed(3)} MWh`;
  $("pvVolts").textContent = d.pv1_v.toFixed(1);
  $("pvAmps").textContent = `${d.pv1_a.toFixed(1)} A DC`;
  $("gridVolts").textContent = d.grid_v.toFixed(1);
  $("coreTemp").textContent = `${d.grid_hz.toFixed(2)} Hz · ${d.temp_c.toFixed(1)} °C`;
}

function renderCurveChart() {
  const ctx = $("curveChart").getContext("2d");
  const series = historyCache.series || [];
  const labels = series.map((p) => formatAxisLabel(p.ts));

  const peakToday = series.reduce((mx, p) => Math.max(mx, p.ac_w || 0), 0);
  $("peakToday").textContent = `Peak in view: ${Math.round(peakToday)} W`;

  let datasets = [];
  if (currentMetric === "power") {
    $("curveTitle").textContent = "Power Generation History";
    const gradAc = ctx.createLinearGradient(0, 0, 0, 260);
    gradAc.addColorStop(0, "rgba(245, 158, 11, 0.42)");
    gradAc.addColorStop(1, "rgba(245, 158, 11, 0.0)");
    datasets = [
      {
        label: "AC Output (W)",
        data: series.map((p) => p.ac_w),
        borderColor: "#fbbf24",
        backgroundColor: gradAc,
        fill: true,
        tension: 0.35,
        borderWidth: 2.2,
        pointRadius: 0,
      },
      {
        label: "PV DC Input (W)",
        data: series.map((p) => p.pv1_w),
        borderColor: "#38bdf8",
        backgroundColor: "transparent",
        tension: 0.35,
        borderWidth: 1.8,
        borderDash: [4, 4],
        pointRadius: 0,
      },
    ];
  } else if (currentMetric === "voltage") {
    $("curveTitle").textContent = "PV & Grid Voltage History";
    datasets = [
      {
        label: "PV1 Voltage (V)",
        data: series.map((p) => p.pv1_v),
        borderColor: "#38bdf8",
        tension: 0.3,
        borderWidth: 2,
        pointRadius: 0,
      },
      {
        label: "Grid Voltage (V)",
        data: series.map((p) => p.grid_v),
        borderColor: "#10b981",
        tension: 0.3,
        borderWidth: 2,
        pointRadius: 0,
      },
    ];
  } else {
    $("curveTitle").textContent = "Inverter Core Temperature";
    datasets = [
      {
        label: "Inverter Temp (°C)",
        data: series.map((p) => p.temp_c),
        borderColor: "#fb7185",
        backgroundColor: "rgba(251, 113, 133, 0.16)",
        fill: true,
        tension: 0.3,
        borderWidth: 2,
        pointRadius: 0,
      },
    ];
  }

  if (curveChart) curveChart.destroy();
  curveChart = new Chart(ctx, {
    type: "line",
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { labels: { color: "#cbd5e1", boxWidth: 12 } },
      },
      scales: {
        x: { ticks: { color: "#64748b", maxTicksLimit: 7 }, grid: { color: "rgba(148,163,184,0.08)" } },
        y: { ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.08)" }, beginAtZero: currentMetric === "power" },
      },
    },
  });
}

function renderDailyChart() {
  const ctx = $("dailyChart").getContext("2d");
  const daily = historyCache.daily || [];
  const best = daily.reduce((mx, d) => Math.max(mx, d.daily_kwh || 0), 0);
  $("bestDayChip").textContent = best > 0 ? `Best: ${best.toFixed(1)} kWh` : "Best: —";

  if (dailyChart) dailyChart.destroy();
  dailyChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: daily.map((d) => d.date.slice(5)),
      datasets: [
        {
          label: "kWh / day",
          data: daily.map((d) => d.daily_kwh),
          backgroundColor: "rgba(16, 185, 129, 0.72)",
          borderColor: "#34d399",
          borderWidth: 1,
          borderRadius: 8,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: "#94a3b8" }, grid: { display: false } },
        y: { ticks: { color: "#94a3b8" }, grid: { color: "rgba(148,163,184,0.08)" }, beginAtZero: true },
      },
    },
  });
}

async function refreshLatest() {
  try {
    const res = await fetch("/api/latest");
    if (res.ok) updateLiveUI(await res.json());
  } catch (err) {
    console.error("latest fetch failed", err);
  }
}

async function refreshHistory() {
  try {
    const res = await fetch(`/api/history?range=${currentRange}`);
    if (res.ok) {
      historyCache = await res.json();
      renderCurveChart();
      renderDailyChart();
    }
  } catch (err) {
    console.error("history fetch failed", err);
  }
}

async function refreshHealth() {
  try {
    const res = await fetch("/api/health");
    if (res.ok) {
      const h = await res.json();
      $("storageBadge").textContent = `Storage: ${h.storage.toUpperCase()} (${h.count} records)`;
    }
  } catch (_) {}
}

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentRange = btn.dataset.range;
    refreshHistory();
  });
});

document.querySelectorAll(".metric-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".metric-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentMetric = btn.dataset.metric;
    renderCurveChart();
  });
});

refreshHealth();
refreshLatest();
refreshHistory();
setInterval(refreshLatest, 10000);
setInterval(() => { refreshHistory(); refreshHealth(); }, 30000);
