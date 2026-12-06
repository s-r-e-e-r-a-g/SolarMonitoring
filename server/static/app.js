const ARC_LEN = 386;
const CO2_KG_PER_KWH = 0.82;

let currentRange = "24h";
let currentMetric = "power";
let historyCache = { series: [], daily: [] };
let latestCache = null;
let curveChart = null;
let dailyChart = null;

const $ = (id) => document.getElementById(id);

function calcKsebEnergyWithDuty(monthlyUnits) {
  const u = Math.max(0, monthlyUnits);
  if (u === 0) return 0;

  let energy = 0;
  if (u <= 250) {
    // Telescopic slabs up to 250 units/month
    const slabs = [
      [50, 3.35],
      [50, 4.25],
      [50, 5.35],
      [50, 7.2],
      [50, 8.5],
    ];
    let rem = u;
    for (const [cap, rate] of slabs) {
      if (rem <= 0) break;
      const take = Math.min(rem, cap);
      energy += take * rate;
      rem -= take;
    }
  } else {
    // Non-telescopic flat rates above 250 units/month
    let rate = 9.2;
    if (u <= 300) rate = 6.75;
    else if (u <= 350) rate = 7.6;
    else if (u <= 400) rate = 7.95;
    else if (u <= 500) rate = 8.25;
    energy = u * rate;
  }
  return energy * 1.1; // + 10% Electricity Duty
}

function getKsebPrefs() {
  const usage = parseFloat(localStorage.getItem("kseb_usage") || "220");
  const surplusRate = parseFloat(localStorage.getItem("kseb_surplus_rate") || "2.79");
  const monthGenRaw = localStorage.getItem("kseb_month_gen") || "";
  return {
    usage: Number.isFinite(usage) && usage > 0 ? usage : 220,
    surplusRate: Number.isFinite(surplusRate) && surplusRate > 0 ? surplusRate : 2.79,
    monthGenOverride: monthGenRaw ? parseFloat(monthGenRaw) : null,
  };
}

function updateKsebCalculator(payload) {
  const prefs = getKsebPrefs();
  const d = payload?.data || { daily_kwh: 0, total_kwh: 0 };
  const monthKwh = payload?.month_kwh || d.daily_kwh || 0;
  const monthDays = Math.max(1, payload?.month_days || 1);

  const autoMonthGen = monthDays >= 3 ? (monthKwh / monthDays) * 30 : Math.max(d.daily_kwh * 30, 480);
  const estMonthGen =
    prefs.monthGenOverride && Number.isFinite(prefs.monthGenOverride) && prefs.monthGenOverride > 0
      ? prefs.monthGenOverride
      : Math.round(autoMonthGen);

  if (!$("ksebMonthGen").value) {
    $("ksebMonthGen").placeholder = `Auto (${Math.round(autoMonthGen)} kWh)`;
  }

  const offsetUnits = Math.min(estMonthGen, prefs.usage);
  const surplusUnits = Math.max(0, estMonthGen - prefs.usage);
  const billSaved =
    calcKsebEnergyWithDuty(prefs.usage) - calcKsebEnergyWithDuty(Math.max(0, prefs.usage - estMonthGen));
  const surplusEarned = surplusUnits * prefs.surplusRate;
  const totalMonthVal = billSaved + surplusEarned;
  const blendedRate = estMonthGen > 0 ? totalMonthVal / estMonthGen : prefs.surplusRate;

  const todayInr = Math.round((d.daily_kwh || 0) * blendedRate);
  const co2 = Math.round((d.total_kwh || 0) * CO2_KG_PER_KWH);

  $("ksebBlendedChip").textContent = `Blended: ₹${blendedRate.toFixed(2)}/kWh`;
  $("ksebBillSaved").textContent = `₹${Math.round(billSaved).toLocaleString("en-IN")}`;
  $("ksebOffsetUnits").textContent = `${Math.round(offsetUnits)} kWh offset`;
  $("ksebSurplusEarned").textContent = `₹${Math.round(surplusEarned).toLocaleString("en-IN")}`;
  $("ksebSurplusUnits").textContent = `${Math.round(surplusUnits)} kWh surplus`;
  $("ksebTotalMonth").textContent = `₹${Math.round(totalMonthVal).toLocaleString("en-IN")}`;
  $("ksebTodayVal").textContent = `Today est: ₹${todayInr.toLocaleString("en-IN")}`;

  $("todaySavings").textContent = `Est. ₹${todayInr.toLocaleString("en-IN")} (KSEB)`;
  $("co2Saved").textContent = `${(d.total_kwh / 1000).toFixed(3)} MWh · ${co2.toLocaleString("en-IN")} kg CO₂`;
  $("monthTrackedChip").textContent = `Month tracked: ${monthKwh.toFixed(1)} kWh (${monthDays}d)`;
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
  updateKsebCalculator(payload);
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

const initPrefs = getKsebPrefs();
$("ksebUsage").value = initPrefs.usage;
$("ksebSurplusRate").value = String(initPrefs.surplusRate);
if (initPrefs.monthGenOverride) $("ksebMonthGen").value = initPrefs.monthGenOverride;

$("ksebUsage").addEventListener("input", (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v) && v > 0) {
    localStorage.setItem("kseb_usage", String(v));
    updateKsebCalculator(latestCache);
  }
});
$("ksebSurplusRate").addEventListener("change", (e) => {
  localStorage.setItem("kseb_surplus_rate", e.target.value);
  updateKsebCalculator(latestCache);
});
$("ksebMonthGen").addEventListener("input", (e) => {
  const raw = e.target.value.trim();
  if (!raw) localStorage.removeItem("kseb_month_gen");
  else localStorage.setItem("kseb_month_gen", raw);
  updateKsebCalculator(latestCache);
});
updateKsebCalculator(null);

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
