const ARC_LEN = 386;
const CO2_KG_PER_KWH = 0.82;

let currentRange = "24h";
let currentMetric = "power";
let historyCache = { series: [], daily: [] };
let latestCache = null;
let curveChart = null;
let dailyChart = null;

const $ = (id) => document.getElementById(id);

function getTariff() {
  const saved = parseFloat(localStorage.getItem("solar_tariff") || "6.5");
  return Number.isFinite(saved) && saved > 0 ? saved : 6.5;
}

function formatTimeIST(iso) {
  return new Date(iso).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatTimeSecIST(iso) {
  return new Date(iso).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatAxisLabel(iso) {
  const d = new Date(iso);
  if (currentRange === "24h") return formatTimeIST(iso);
  return (
    d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short" }) +
    " " +
    formatTimeIST(iso)
  );
}

function updateSavingsAndTotals(d) {
  const tariff = getTariff();
  const inr = Math.round((d.daily_kwh || 0) * tariff);
  const co2 = Math.round((d.total_kwh || 0) * CO2_KG_PER_KWH);
  $("todaySavings").textContent = `Est. ₹${inr.toLocaleString("en-IN")} saved`;
  $("co2Saved").textContent = `${(d.total_kwh / 1000).toFixed(3)} MWh · ${co2.toLocaleString("en-IN")} kg CO₂`;
}

function updateLiveUI(payload) {
  latestCache = payload;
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

  const loadPct = Math.max(0, Math.min(100, payload.load_pct || 0));
  $("arcProgress").style.strokeDashoffset = (ARC_LEN * (1 - loadPct / 100)).toFixed(1);
  $("acWatts").textContent = Math.round(d.ac_w).toLocaleString("en-IN");
  $("loadPct").textContent = `${loadPct.toFixed(1)}%`;
  $("effPct").textContent = payload.efficiency_pct > 0 ? `${payload.efficiency_pct.toFixed(1)}%` : "—";
  const lossW = d.pv1_w > d.ac_w && d.pv1_w > 20 ? Math.round(d.pv1_w - d.ac_w) : 0;
  $("dcLoss").textContent = d.pv1_w > 20 ? `${lossW} W` : "—";
  $("lastSync").textContent = formatTimeIST(d.ts);

  // Energy flow
  $("flowPvWatts").textContent = `${Math.round(d.pv1_w).toLocaleString("en-IN")} W`;
  $("flowPvSub").textContent = `${d.pv1_v.toFixed(1)} V · ${d.pv1_a.toFixed(1)} A`;
  $("flowEff").textContent = payload.efficiency_pct > 0 ? `${payload.efficiency_pct.toFixed(1)} %` : "Idle";
  $("flowTemp").textContent = `Temp ${d.temp_c.toFixed(1)} °C`;
  $("flowGridWatts").textContent = `${Math.round(d.ac_w).toLocaleString("en-IN")} W`;
  $("flowGridSub").textContent = `${d.grid_v.toFixed(1)} V · ${d.grid_hz.toFixed(2)} Hz`;

  const thermalChip = $("thermalChip");
  thermalChip.textContent = `Core ${d.temp_c.toFixed(1)} °C`;
  thermalChip.className =
    d.temp_c >= 75 ? "chip warn mono" : d.temp_c >= 62 ? "chip amber mono" : "chip mono";

  $("pipeDc").classList.toggle("idle", d.pv1_w < 15);
  $("pipeAc").classList.toggle("idle", d.ac_w < 15);

  $("dailyKwh").textContent = d.daily_kwh.toFixed(1);
  $("totalKwh").textContent = d.total_kwh.toFixed(1);
  $("gridVolts").textContent = d.grid_v.toFixed(1);
  $("coreTemp").textContent = `${d.grid_hz.toFixed(2)} Hz · ${d.temp_c.toFixed(1)} °C`;
  updateSavingsAndTotals(d);
}

function updatePeakAndTable(series) {
  let peakW = 0;
  let peakTs = null;
  for (const p of series) {
    if ((p.ac_w || 0) >= peakW) {
      peakW = p.ac_w || 0;
      peakTs = p.ts;
    }
  }
  $("peakTodayVal").textContent = Math.round(peakW).toLocaleString("en-IN");
  $("peakTodayTime").textContent = peakTs ? `At ${formatTimeIST(peakTs)} IST` : "At — IST";

  const tbody = $("streamBody");
  if (!series.length) {
    tbody.innerHTML = "<tr><td colspan='8' class='empty-row mono'>No readings in this window yet.</td></tr>";
    return;
  }

  const recent = series.slice(-8).reverse();
  tbody.innerHTML = recent
    .map(
      (p) => `
      <tr>
        <td class="mono">${formatTimeSecIST(p.ts)}</td>
        <td><span class="chip ${p.status_code >= 3 ? "warn" : ""}">${p.status}</span></td>
        <td class="mono">${p.pv1_v.toFixed(1)}V / ${p.pv1_a.toFixed(1)}A</td>
        <td class="mono">${Math.round(p.pv1_w)} W</td>
        <td class="mono">${p.grid_v.toFixed(1)}V / ${p.grid_hz.toFixed(2)}Hz</td>
        <td class="mono"><b>${Math.round(p.ac_w)} W</b></td>
        <td class="mono">${p.daily_kwh.toFixed(1)} kWh</td>
        <td class="mono">${p.temp_c.toFixed(1)} °C</td>
      </tr>`
    )
    .join("");
}

function renderCurveChart() {
  const ctx = $("curveChart").getContext("2d");
  const series = historyCache.series || [];
  const labels = series.map((p) => formatAxisLabel(p.ts));

  let datasets = [];
  if (currentMetric === "power") {
    $("curveTitle").textContent = "Power Generation History";
    const gradAc = ctx.createLinearGradient(0, 0, 0, 270);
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
        borderWidth: 2.3,
        pointRadius: series.length < 15 ? 3 : 0,
      },
      {
        label: "PV DC Input (W)",
        data: series.map((p) => p.pv1_w),
        borderColor: "#38bdf8",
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
        pointRadius: series.length < 15 ? 3 : 0,
      },
      {
        label: "Grid Voltage (V)",
        data: series.map((p) => p.grid_v),
        borderColor: "#10b981",
        tension: 0.3,
        borderWidth: 2,
        pointRadius: series.length < 15 ? 3 : 0,
      },
    ];
  } else if (currentMetric === "freq") {
    $("curveTitle").textContent = "Grid Frequency Stability";
    datasets = [
      {
        label: "Grid Frequency (Hz)",
        data: series.map((p) => p.grid_hz),
        borderColor: "#34d399",
        tension: 0.25,
        borderWidth: 2,
        pointRadius: series.length < 15 ? 3 : 0,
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
        pointRadius: series.length < 15 ? 3 : 0,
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
      plugins: { legend: { labels: { color: "#cbd5e1", boxWidth: 12 } } },
      scales: {
        x: { ticks: { color: "#64748b", maxTicksLimit: 7 }, grid: { color: "rgba(148,163,184,0.08)" } },
        y: {
          ticks: { color: "#94a3b8" },
          grid: { color: "rgba(148,163,184,0.08)" },
          beginAtZero: currentMetric === "power",
        },
      },
    },
  });
}

function renderDailyChart() {
  const ctx = $("dailyChart").getContext("2d");
  const daily = historyCache.daily || [];
  const best = daily.reduce((mx, d) => Math.max(mx, d.daily_kwh || 0), 0);
  $("bestDayChip").textContent = best > 0 ? `Best: ${best.toFixed(1)} kWh` : "Best: —";

  const barGrad = ctx.createLinearGradient(0, 0, 0, 260);
  barGrad.addColorStop(0, "rgba(16, 185, 129, 0.9)");
  barGrad.addColorStop(1, "rgba(16, 185, 129, 0.25)");

  if (dailyChart) dailyChart.destroy();
  dailyChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: daily.map((d) => d.date.slice(5)),
      datasets: [
        {
          label: "Yield (kWh)",
          data: daily.map((d) => d.daily_kwh),
          backgroundColor: barGrad,
          borderColor: "#34d399",
          borderWidth: 1,
          borderRadius: 8,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            afterLabel: (ctxItem) => {
              const row = daily[ctxItem.dataIndex];
              return row ? `Peak: ${Math.round(row.peak_ac_w)} W · Avg Temp: ${row.avg_temp_c} °C` : "";
            },
          },
        },
      },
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
      updatePeakAndTable(historyCache.series || []);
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
      $("storageBadge").textContent = `Storage: ${h.storage.toUpperCase()} (${h.count.toLocaleString("en-IN")} records)`;
    }
  } catch (_) {}
}

$("tariffInput").value = getTariff();
$("tariffInput").addEventListener("change", (e) => {
  const val = parseFloat(e.target.value);
  if (Number.isFinite(val) && val > 0) {
    localStorage.setItem("solar_tariff", String(val));
    if (latestCache?.has_data) updateSavingsAndTotals(latestCache.data);
  }
});

$("refreshBtn").addEventListener("click", () => {
  const btn = $("refreshBtn");
  btn.classList.remove("spin");
  void btn.offsetWidth;
  btn.classList.add("spin");
  refreshLatest();
  refreshHistory();
  refreshHealth();
});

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
setInterval(() => {
  refreshHistory();
  refreshHealth();
}, 30000);
