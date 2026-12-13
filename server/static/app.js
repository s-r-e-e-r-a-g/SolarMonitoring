const ARC_LEN = 386;
const CO2_KG_PER_KWH = 0.82;
const RATED_KW = 4.0;

let currentRange = "24h";
let currentMetric = "power";
let currentDailyMode = "kwh";
let currentBlendedRate = 2.79;
let filterStart = "";
let filterEnd = "";
let filterStatus = "all";
let activeOnly = false;
let showMovingAvg = true;
let smoothCurve = true;
let logLimit = 25;
let historyCache = { series: [], recent: [], daily: [], stats: {}, total_points: 0 };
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

function getTodayIST() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function calcDayKsebValue(dayKwh, prefs = getKsebPrefs()) {
  const kwh = Math.max(0, dayKwh || 0);
  const dailyUsage = prefs.usage / 30;
  const effectiveBillRate = calcKsebEnergyWithDuty(prefs.usage) / prefs.usage;
  const offsetKwh = Math.min(kwh, dailyUsage);
  const surplusKwh = Math.max(0, kwh - dailyUsage);
  return Math.round(offsetKwh * effectiveBillRate + surplusKwh * prefs.surplusRate);
}

function getAutoMonthGen(dailyList, fallbackDailyKwh) {
  const todayKey = getTodayIST();
  const completed = (dailyList || []).filter((row) => row.date < todayKey && row.daily_kwh > 0);
  if (completed.length >= 1) {
    const avg = completed.reduce((acc, row) => acc + row.daily_kwh, 0) / completed.length;
    return Math.round(avg * 30);
  }
  return Math.round(Math.max((fallbackDailyKwh || 0) * 30, 480));
}

function updateKsebCalculator(payload) {
  const prefs = getKsebPrefs();
  const d = payload?.data || { daily_kwh: 0, total_kwh: 0 };
  const monthKwh = payload?.month_kwh || d.daily_kwh || 0;
  const monthDays = Math.max(1, payload?.month_days || 1);

  const autoMonthGen = getAutoMonthGen(historyCache.daily, d.daily_kwh);
  const estMonthGen =
    prefs.monthGenOverride && Number.isFinite(prefs.monthGenOverride) && prefs.monthGenOverride > 0
      ? prefs.monthGenOverride
      : autoMonthGen;

  if (!$("ksebMonthGen").value) {
    $("ksebMonthGen").placeholder = `Auto (${autoMonthGen} kWh)`;
  }

  const offsetUnits = Math.min(estMonthGen, prefs.usage);
  const surplusUnits = Math.max(0, estMonthGen - prefs.usage);
  const billSaved =
    calcKsebEnergyWithDuty(prefs.usage) - calcKsebEnergyWithDuty(Math.max(0, prefs.usage - estMonthGen));
  const surplusEarned = surplusUnits * prefs.surplusRate;
  const totalMonthVal = billSaved + surplusEarned;
  const blendedRate = estMonthGen > 0 ? totalMonthVal / estMonthGen : prefs.surplusRate;
  currentBlendedRate = blendedRate;

  // Per-day valuation uses daily home offset (usage/30) + surplus, so yesterday never drifts with today.
  const todayInr = calcDayKsebValue(d.daily_kwh || 0, prefs);
  const todayMonthPrefix = getTodayIST().slice(0, 7);
  const thisMonthRows = (historyCache.daily || []).filter((r) => r.date.startsWith(todayMonthPrefix));
  const trackedMonthInr =
    thisMonthRows.length > 0
      ? thisMonthRows.reduce((sum, r) => sum + calcDayKsebValue(r.daily_kwh, prefs), 0)
      : Math.round(monthKwh * blendedRate);
  const lifetimeInr = Math.round((d.total_kwh || 0) * blendedRate);
  const co2 = Math.round((d.total_kwh || 0) * CO2_KG_PER_KWH);
  const todayCo2 = ((d.daily_kwh || 0) * CO2_KG_PER_KWH).toFixed(1);
  const specYield = ((d.daily_kwh || 0) / RATED_KW).toFixed(2);
  const capFactor = (((d.daily_kwh || 0) / (RATED_KW * 24)) * 100).toFixed(1);

  $("ksebBlendedChip").textContent = `Blended: ₹${blendedRate.toFixed(2)}/kWh`;
  $("ksebBillSaved").textContent = `₹${Math.round(billSaved).toLocaleString("en-IN")}`;
  $("ksebOffsetUnits").textContent = `${Math.round(offsetUnits)} kWh offset`;
  $("ksebSurplusEarned").textContent = `₹${Math.round(surplusEarned).toLocaleString("en-IN")}`;
  $("ksebSurplusUnits").textContent = `${Math.round(surplusUnits)} kWh surplus`;
  $("ksebTotalMonth").textContent = `₹${Math.round(totalMonthVal).toLocaleString("en-IN")}`;
  $("ksebTodayVal").textContent = `30d projection · ${estMonthGen} kWh`;

  $("ksebTodayBig").textContent = `₹${todayInr.toLocaleString("en-IN")}`;
  $("ksebTodayKwhSub").textContent = `${(d.daily_kwh || 0).toFixed(1)} kWh today`;
  $("ksebTrackedMonthInr").textContent = `₹${trackedMonthInr.toLocaleString("en-IN")}`;
  $("ksebTrackedMonthSub").textContent = `${monthKwh.toFixed(1)} kWh (${monthDays}d tracked)`;
  $("ksebLifetimeInr").textContent = `₹${lifetimeInr.toLocaleString("en-IN")}`;
  $("ksebLifetimeSub").textContent = `${(d.total_kwh || 0).toFixed(1)} kWh total`;

  $("todaySavings").textContent = `Est. ₹${todayInr.toLocaleString("en-IN")} (KSEB)`;
  $("co2Saved").textContent = `${(d.total_kwh / 1000).toFixed(3)} MWh · ${co2.toLocaleString("en-IN")} kg CO₂`;
  $("diagSpecYield").textContent = specYield;
  $("diagCapFactor").textContent = `24h Cap. Factor: ${capFactor}%`;
  $("diagTodayCo2").textContent = `${todayCo2} kg`;

  if (historyCache.daily?.length) {
    renderDailyChart();
    renderDailyTable();
  }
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

  const isSleeping = !payload.online;
  const isIdleOrStandby = isSleeping || d.status_code === 0 || (d.pv1_w < 15 && d.ac_w < 120);
  const displayPvW = isSleeping ? 0 : d.pv1_w;
  const displayAcW = isIdleOrStandby ? 0 : d.ac_w;
  const displayEffPct = isIdleOrStandby ? 0 : payload.efficiency_pct;
  const ratedAcW = payload.rated_ac_w || 4000;

  const badge = $("invStatusBadge");
  badge.textContent = isSleeping ? "Sleeping" : (d.status || "Unknown");
  badge.className = !isSleeping && d.status_code >= 3 ? "chip warn" : "chip";

  const loadPct = Math.max(0, Math.min(100, (displayAcW / ratedAcW) * 100));
  $("arcProgress").style.strokeDashoffset = (ARC_LEN * (1 - loadPct / 100)).toFixed(1);
  $("acWatts").textContent = Math.round(displayAcW).toLocaleString("en-IN");
  $("loadPct").textContent = `${loadPct.toFixed(1)}%`;
  $("effPct").textContent = displayEffPct > 0 ? `${displayEffPct.toFixed(1)}%` : "—";
  const lossW = displayPvW > displayAcW && displayPvW > 20 ? Math.round(displayPvW - displayAcW) : 0;
  $("dcLoss").textContent = displayPvW > 20 ? `${lossW} W` : "—";
  $("lastSync").textContent = formatTimeIST(d.ts);

  // Energy flow
  $("flowPvWatts").textContent = `${Math.round(displayPvW).toLocaleString("en-IN")} W`;
  $("flowPvSub").textContent = `${d.pv1_v.toFixed(1)} V · ${d.pv1_a.toFixed(1)} A`;
  $("flowEff").textContent = displayEffPct > 0 ? `${displayEffPct.toFixed(1)} %` : "Idle";
  $("flowTemp").textContent = `Temp ${d.temp_c.toFixed(1)} °C`;
  $("flowGridWatts").textContent = `${Math.round(displayAcW).toLocaleString("en-IN")} W`;
  $("flowGridSub").textContent = `${d.grid_v.toFixed(1)} V · ${d.grid_hz.toFixed(2)} Hz`;

  const thermalChip = $("thermalChip");
  thermalChip.textContent = `Core ${d.temp_c.toFixed(1)} °C`;
  thermalChip.className =
    d.temp_c >= 75 ? "chip warn mono" : d.temp_c >= 62 ? "chip amber mono" : "chip mono";

  $("pipeDc").classList.toggle("idle", displayPvW < 15);
  $("pipeAc").classList.toggle("idle", displayAcW < 15);

  $("dailyKwh").textContent = d.daily_kwh.toFixed(1);
  $("totalKwh").textContent = d.total_kwh.toFixed(1);
  $("gridVolts").textContent = d.grid_v.toFixed(1);
  $("coreTemp").textContent = `${d.grid_hz.toFixed(2)} Hz · ${d.temp_c.toFixed(1)} °C`;
  updateKsebCalculator(payload);
}

function computeRollingAvg(values, windowSize = 7) {
  return values.map((_, idx) => {
    const start = Math.max(0, idx - windowSize + 1);
    const slice = values.slice(start, idx + 1);
    const sum = slice.reduce((acc, v) => acc + v, 0);
    return Number((sum / slice.length).toFixed(2));
  });
}

function updateFilterSummary() {
  const parts = [filterStart || filterEnd ? `${filterStart || "…"} → ${filterEnd || "…"}` : currentRange.toUpperCase()];
  if (filterStatus !== "all") parts.push(filterStatus);
  if (activeOnly) parts.push(">20W");
  const total = historyCache.total_points || 0;
  if (total > 0) parts.push(`${total.toLocaleString("en-IN")} pts`);
  $("filterSummaryChip").textContent = parts.join(" · ");
}

function updatePeakAndTable(series, recentSource) {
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
  const rows = (recentSource && recentSource.length ? recentSource : series).slice(-logLimit).reverse();
  $("recentCountChip").textContent = `${rows.length} shown`;

  if (!rows.length) {
    tbody.innerHTML = "<tr><td colspan='9' class='empty-row mono'>No readings match the current filter.</td></tr>";
    return;
  }

  tbody.innerHTML = rows
    .map((p) => {
      const eff = p.pv1_w > 20 && p.ac_w > 0 ? `${Math.min(100, (p.ac_w / p.pv1_w) * 100).toFixed(1)}%` : "—";
      return `
      <tr>
        <td class="mono">${formatTimeSecIST(p.ts)}</td>
        <td><span class="chip ${p.status_code >= 3 ? "warn" : ""}">${p.status}</span></td>
        <td class="mono">${p.pv1_v.toFixed(1)}V / ${p.pv1_a.toFixed(1)}A</td>
        <td class="mono">${Math.round(p.pv1_w)} W</td>
        <td class="mono">${p.grid_v.toFixed(1)}V / ${p.grid_hz.toFixed(2)}Hz</td>
        <td class="mono"><b>${Math.round(p.ac_w)} W</b></td>
        <td class="mono">${eff}</td>
        <td class="mono">${p.daily_kwh.toFixed(1)} kWh</td>
        <td class="mono">${p.temp_c.toFixed(1)} °C</td>
      </tr>`;
    })
    .join("");
}

function updateCurveStatsStrip(values, unit, decimals = 0) {
  const count = values.length;
  $("chartStatCount").textContent = `${(historyCache.total_points || count).toLocaleString("en-IN")}`;
  if (!count) {
    $("chartStatPeak").textContent = "—";
    $("chartStatAvg").textContent = "—";
    $("chartStatMin").textContent = "—";
    return;
  }
  const peak = Math.max(...values);
  const min = Math.min(...values);
  const avg = values.reduce((a, b) => a + b, 0) / count;
  const fmt = (v) => `${v.toFixed(decimals)} ${unit}`;
  $("chartStatPeak").textContent = fmt(peak);
  $("chartStatAvg").textContent = fmt(avg);
  $("chartStatMin").textContent = fmt(min);
}

function renderCurveChart() {
  const ctx = $("curveChart").getContext("2d");
  const series = historyCache.series || [];
  const labels = series.map((p) => formatAxisLabel(p.ts));
  const tension = smoothCurve ? 0.34 : 0;
  const ptRadius = series.length < 18 ? 3 : 0;

  let datasets = [];
  let scales = {
    x: {
      ticks: { color: "#64748b", maxTicksLimit: 8 },
      grid: { color: "rgba(148,163,184,0.08)" },
    },
    y: {
      ticks: { color: "#94a3b8" },
      grid: { color: "rgba(148,163,184,0.08)" },
      beginAtZero: currentMetric === "power" || currentMetric === "current",
    },
  };

  if (currentMetric === "power") {
    $("curveTitle").textContent = "Power Generation History";
    const acVals = series.map((p) => p.ac_w);
    updateCurveStatsStrip(acVals, "W", 0);
    const gradAc = ctx.createLinearGradient(0, 0, 0, 270);
    gradAc.addColorStop(0, "rgba(245, 158, 11, 0.42)");
    gradAc.addColorStop(1, "rgba(245, 158, 11, 0.0)");
    datasets = [
      {
        label: "AC Output (W)",
        data: acVals,
        borderColor: "#fbbf24",
        backgroundColor: gradAc,
        fill: true,
        tension,
        borderWidth: 2.3,
        pointRadius: ptRadius,
        pointHoverRadius: 5,
      },
      {
        label: "PV DC Input (W)",
        data: series.map((p) => p.pv1_w),
        borderColor: "#38bdf8",
        tension,
        borderWidth: 1.7,
        borderDash: [4, 4],
        pointRadius: 0,
        pointHoverRadius: 4,
      },
    ];
    if (showMovingAvg && acVals.length >= 4) {
      datasets.push({
        label: "AC Trend Avg (W)",
        data: computeRollingAvg(acVals, 9),
        borderColor: "#10b981",
        tension: 0.4,
        borderWidth: 1.8,
        pointRadius: 0,
      });
    }
  } else if (currentMetric === "voltage") {
    $("curveTitle").textContent = "PV DC & Grid AC Voltage (Dual Axis)";
    const pvVals = series.map((p) => p.pv1_v);
    updateCurveStatsStrip(pvVals, "V (PV)", 1);
    datasets = [
      {
        label: "PV1 Voltage (V)",
        data: pvVals,
        borderColor: "#38bdf8",
        yAxisID: "y",
        tension,
        borderWidth: 2.1,
        pointRadius: ptRadius,
      },
      {
        label: "Grid Voltage (V)",
        data: series.map((p) => p.grid_v),
        borderColor: "#10b981",
        yAxisID: "y1",
        tension,
        borderWidth: 2.1,
        pointRadius: ptRadius,
      },
    ];
    scales.y.title = { display: true, text: "PV1 (V)", color: "#38bdf8", font: { size: 11 } };
    scales.y1 = {
      position: "right",
      ticks: { color: "#34d399" },
      grid: { drawOnChartArea: false },
      title: { display: true, text: "Grid (V)", color: "#34d399", font: { size: 11 } },
    };
  } else if (currentMetric === "current") {
    $("curveTitle").textContent = "PV & Grid Current History";
    const pvAmps = series.map((p) => p.pv1_a);
    updateCurveStatsStrip(pvAmps, "A (PV)", 1);
    datasets = [
      {
        label: "PV1 Current (A)",
        data: pvAmps,
        borderColor: "#38bdf8",
        backgroundColor: "rgba(56, 189, 248, 0.14)",
        fill: true,
        tension,
        borderWidth: 2,
        pointRadius: ptRadius,
      },
      {
        label: "Grid Current (A)",
        data: series.map((p) => p.grid_a),
        borderColor: "#fbbf24",
        tension,
        borderWidth: 2,
        pointRadius: ptRadius,
      },
    ];
  } else if (currentMetric === "freq") {
    $("curveTitle").textContent = "Grid Frequency Stability";
    const hzVals = series.map((p) => p.grid_hz);
    updateCurveStatsStrip(hzVals.filter((v) => v > 0), "Hz", 2);
    datasets = [
      {
        label: "Grid Frequency (Hz)",
        data: hzVals,
        borderColor: "#34d399",
        tension,
        borderWidth: 2,
        pointRadius: ptRadius,
      },
      {
        label: "Nominal 50.00 Hz",
        data: hzVals.map(() => 50.0),
        borderColor: "rgba(148, 163, 184, 0.45)",
        borderDash: [5, 5],
        borderWidth: 1.2,
        pointRadius: 0,
      },
    ];
  } else {
    $("curveTitle").textContent = "Inverter Core Temperature & Output";
    const temps = series.map((p) => p.temp_c);
    updateCurveStatsStrip(temps.filter((v) => v > 0), "°C", 1);
    datasets = [
      {
        label: "Inverter Temp (°C)",
        data: temps,
        borderColor: "#fb7185",
        backgroundColor: "rgba(251, 113, 133, 0.16)",
        fill: true,
        yAxisID: "y",
        tension,
        borderWidth: 2.1,
        pointRadius: ptRadius,
      },
      {
        label: "AC Output (W)",
        data: series.map((p) => p.ac_w),
        borderColor: "rgba(251, 191, 36, 0.55)",
        borderDash: [3, 3],
        yAxisID: "y1",
        tension,
        borderWidth: 1.4,
        pointRadius: 0,
      },
    ];
    scales.y.title = { display: true, text: "Temp (°C)", color: "#fb7185", font: { size: 11 } };
    scales.y1 = {
      position: "right",
      beginAtZero: true,
      ticks: { color: "#fbbf24" },
      grid: { drawOnChartArea: false },
      title: { display: true, text: "AC (W)", color: "#fbbf24", font: { size: 11 } },
    };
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
        legend: { labels: { color: "#cbd5e1", boxWidth: 12, usePointStyle: true } },
        tooltip: {
          backgroundColor: "rgba(8, 13, 25, 0.94)",
          borderColor: "rgba(148, 163, 184, 0.25)",
          borderWidth: 1,
          padding: 10,
          callbacks: {
            afterBody: (items) => {
              const idx = items?.[0]?.dataIndex;
              const p = series[idx];
              if (!p) return "";
              const eff = p.pv1_w > 20 ? `${Math.min(100, (p.ac_w / p.pv1_w) * 100).toFixed(1)}%` : "—";
              return [
                `Status: ${p.status} · Eff: ${eff}`,
                `PV: ${p.pv1_v.toFixed(1)}V / ${p.pv1_a.toFixed(1)}A · Grid: ${p.grid_v.toFixed(1)}V / ${p.grid_hz.toFixed(2)}Hz`,
                `Today: ${p.daily_kwh.toFixed(1)} kWh · Temp: ${p.temp_c.toFixed(1)} °C`,
              ];
            },
          },
        },
      },
      scales,
    },
  });
}

function renderDailyChart() {
  const ctx = $("dailyChart").getContext("2d");
  const daily = historyCache.daily || [];
  const prefs = getKsebPrefs();
  const mode = currentDailyMode;

  const values = daily.map((d) => {
    if (mode === "inr") return calcDayKsebValue(d.daily_kwh, prefs);
    if (mode === "peak") return Math.round(d.peak_ac_w || 0);
    return d.daily_kwh;
  });
  const best = values.reduce((mx, v) => Math.max(mx, v || 0), 0);
  const nonZero = values.filter((v) => v > 0);
  const avg = nonZero.length ? nonZero.reduce((a, b) => a + b, 0) / nonZero.length : 0;
  const total = values.reduce((a, b) => a + (b || 0), 0);

  if (mode === "inr") {
    $("dailyChartTitle").textContent = "Estimated Value by Day (₹)";
    $("bestDayChip").textContent = best > 0 ? `Best: ₹${best.toLocaleString("en-IN")}` : "Best: —";
    $("dailyStatAvg").textContent = avg > 0 ? `₹${Math.round(avg).toLocaleString("en-IN")}` : "—";
    $("dailyStatTotal").textContent = total > 0 ? `₹${Math.round(total).toLocaleString("en-IN")}` : "—";
  } else if (mode === "peak") {
    $("dailyChartTitle").textContent = "Peak AC Output by Day (W)";
    $("bestDayChip").textContent = best > 0 ? `Best: ${best.toLocaleString("en-IN")} W` : "Best: —";
    $("dailyStatAvg").textContent = avg > 0 ? `${Math.round(avg).toLocaleString("en-IN")} W` : "—";
    $("dailyStatTotal").textContent = best > 0 ? `${best.toLocaleString("en-IN")} W max` : "—";
  } else {
    $("dailyChartTitle").textContent = "Energy by Day (kWh)";
    $("bestDayChip").textContent = best > 0 ? `Best: ${best.toFixed(1)} kWh` : "Best: —";
    $("dailyStatAvg").textContent = avg > 0 ? `${avg.toFixed(1)} kWh` : "—";
    $("dailyStatTotal").textContent = total > 0 ? `${total.toFixed(1)} kWh` : "—";
  }
  $("dailyStatDays").textContent = `${nonZero.length} / ${daily.length}d`;

  const barGrad = ctx.createLinearGradient(0, 0, 0, 260);
  if (mode === "inr") {
    barGrad.addColorStop(0, "rgba(245, 158, 11, 0.92)");
    barGrad.addColorStop(1, "rgba(245, 158, 11, 0.25)");
  } else if (mode === "peak") {
    barGrad.addColorStop(0, "rgba(56, 189, 248, 0.92)");
    barGrad.addColorStop(1, "rgba(56, 189, 248, 0.25)");
  } else {
    barGrad.addColorStop(0, "rgba(16, 185, 129, 0.9)");
    barGrad.addColorStop(1, "rgba(16, 185, 129, 0.25)");
  }

  const borderColor = mode === "inr" ? "#fbbf24" : mode === "peak" ? "#38bdf8" : "#34d399";
  const avgLineColor = mode === "inr" ? "#fde047" : "#94a3b8";

  if (dailyChart) dailyChart.destroy();
  dailyChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels: daily.map((d) => d.date.slice(5)),
      datasets: [
        {
          label: mode === "inr" ? "Est. Value (₹)" : mode === "peak" ? "Peak AC (W)" : "Yield (kWh)",
          data: values,
          backgroundColor: daily.map((d) =>
            filterStart && filterStart === d.date && filterEnd === d.date ? "#fde047" : barGrad
          ),
          borderColor,
          borderWidth: 1,
          borderRadius: 8,
          order: 2,
        },
        ...(avg > 0
          ? [
              {
                type: "line",
                label: "Daily Avg",
                data: daily.map(() => Number(avg.toFixed(1))),
                borderColor: avgLineColor,
                borderDash: [5, 5],
                borderWidth: 1.5,
                pointRadius: 0,
                order: 1,
              },
            ]
          : []),
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      onClick: (_evt, elements) => {
        if (!elements || !elements.length) return;
        const row = daily[elements[0].index];
        if (!row) return;
        if (filterStart === row.date && filterEnd === row.date) {
          filterStart = "";
          filterEnd = "";
        } else {
          filterStart = row.date;
          filterEnd = row.date;
        }
        $("filterStart").value = filterStart;
        $("filterEnd").value = filterEnd;
        refreshHistory();
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "rgba(8, 13, 25, 0.94)",
          borderColor: "rgba(148, 163, 184, 0.25)",
          borderWidth: 1,
          callbacks: {
            afterLabel: (ctxItem) => {
              const row = daily[ctxItem.dataIndex];
              if (!row) return "";
              const valInr = calcDayKsebValue(row.daily_kwh, prefs);
              return [
                `${row.daily_kwh.toFixed(1)} kWh · ₹${valInr} · Peak: ${Math.round(row.peak_ac_w)} W`,
                "Click bar to zoom to this day",
              ];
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

function renderDailyTable() {
  const daily = (historyCache.daily || []).slice().reverse();
  const prefs = getKsebPrefs();
  const tbody = $("dailyBody");
  const tfoot = $("dailyFoot");
  $("monthTrackedChip").textContent = `${daily.length} day${daily.length === 1 ? "" : "s"} tracked`;

  if (!daily.length) {
    tbody.innerHTML = "<tr><td colspan='7' class='empty-row mono'>Waiting for daily data…</td></tr>";
    tfoot.innerHTML = "";
    return;
  }

  let sumKwh = 0;
  let maxPeak = 0;
  let sumInr = 0;
  let sumCo2 = 0;

  tbody.innerHTML = daily
    .map((d) => {
      const kwh = d.daily_kwh || 0;
      const inr = calcDayKsebValue(kwh, prefs);
      const co2 = kwh * CO2_KG_PER_KWH;
      const yld = kwh / RATED_KW;
      sumKwh += kwh;
      maxPeak = Math.max(maxPeak, d.peak_ac_w || 0);
      sumInr += inr;
      sumCo2 += co2;
      return `
      <tr>
        <td class="mono">${d.date}</td>
        <td class="mono"><b>${kwh.toFixed(1)} kWh</b></td>
        <td class="mono">${yld.toFixed(2)}</td>
        <td class="mono">${Math.round(d.peak_ac_w).toLocaleString("en-IN")} W</td>
        <td class="mono">${d.avg_temp_c.toFixed(1)} / ${(d.max_temp_c ?? d.avg_temp_c).toFixed(1)} °C</td>
        <td class="mono val-accent">₹${inr.toLocaleString("en-IN")}</td>
        <td class="mono">${co2.toFixed(1)} kg</td>
      </tr>`;
    })
    .join("");

  tfoot.innerHTML = `
    <tr>
      <td class="mono">Total (${daily.length}d)</td>
      <td class="mono">${sumKwh.toFixed(1)} kWh</td>
      <td class="mono">${(sumKwh / daily.length / RATED_KW).toFixed(2)} avg</td>
      <td class="mono">${Math.round(maxPeak).toLocaleString("en-IN")} W</td>
      <td class="mono">—</td>
      <td class="mono">₹${sumInr.toLocaleString("en-IN")}</td>
      <td class="mono">${sumCo2.toFixed(1)} kg</td>
    </tr>`;
}

function renderDiagnostics(stats) {
  const s = stats || {};
  $("diagWindowChip").textContent = `${currentRange.toUpperCase()} Window`;
  if (s.active_start && s.active_end) {
    $("diagActiveWindow").textContent = `${formatTimeIST(s.active_start)} → ${formatTimeIST(s.active_end)}`;
  } else {
    $("diagActiveWindow").textContent = "—";
  }
  $("diagSamples").textContent = `${(s.samples || 0).toLocaleString("en-IN")} samples`;
  $("diagAvgEff").textContent = s.avg_eff_pct > 0 ? `${s.avg_eff_pct.toFixed(1)} %` : "— %";
  $("diagGridRange").textContent =
    s.max_grid_v > 0 ? `${s.min_grid_v.toFixed(1)} – ${s.max_grid_v.toFixed(1)} V` : "— V";
  $("diagTempRange").textContent =
    s.max_temp_c > 0 ? `${s.min_temp_c.toFixed(1)} – ${s.max_temp_c.toFixed(1)} °C` : "— °C";
}

async function refreshLatest() {
  try {
    const res = await fetch("/api/latest");
    if (res.ok) updateLiveUI(await res.json());
  } catch (err) {
    console.error("latest fetch failed", err);
  }
}

function buildHistoryQuery() {
  const params = new URLSearchParams({ range: currentRange });
  if (filterStart) params.set("start", filterStart);
  if (filterEnd) params.set("end", filterEnd);
  if (filterStatus !== "all") params.set("status", filterStatus);
  if (activeOnly) params.set("min_w", "20");
  return params.toString();
}

async function refreshHistory() {
  try {
    const res = await fetch(`/api/history?${buildHistoryQuery()}`);
    if (res.ok) {
      historyCache = await res.json();
      updateFilterSummary();
      updatePeakAndTable(historyCache.series || [], historyCache.recent || []);
      renderDiagnostics(historyCache.stats);
      renderCurveChart();
      updateKsebCalculator(latestCache);
      renderDailyChart();
      renderDailyTable();
    }
  } catch (err) {
    console.error("history fetch failed", err);
  }
}

function exportFilteredCsv() {
  const rows = historyCache.series || [];
  if (!rows.length) return;
  const header = "ts_utc,status,pv1_v,pv1_a,pv1_w,grid_v,grid_a,grid_hz,ac_w,daily_kwh,total_kwh,temp_c";
  const lines = rows.map((r) =>
    [r.ts, r.status, r.pv1_v, r.pv1_a, r.pv1_w, r.grid_v, r.grid_a, r.grid_hz, r.ac_w, r.daily_kwh, r.total_kwh, r.temp_c].join(",")
  );
  const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `solar-telemetry-${filterStart || currentRange}.csv`;
  a.click();
  URL.revokeObjectURL(url);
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
    filterStart = "";
    filterEnd = "";
    $("filterStart").value = "";
    $("filterEnd").value = "";
    refreshHistory();
  });
});

$("filterStart").addEventListener("change", (e) => {
  filterStart = e.target.value;
  refreshHistory();
});
$("filterEnd").addEventListener("change", (e) => {
  filterEnd = e.target.value;
  refreshHistory();
});
$("filterStatus").addEventListener("change", (e) => {
  filterStatus = e.target.value;
  refreshHistory();
});
$("activeOnlyBtn").addEventListener("click", () => {
  activeOnly = !activeOnly;
  $("activeOnlyBtn").classList.toggle("active", activeOnly);
  refreshHistory();
});
$("maToggleBtn").addEventListener("click", () => {
  showMovingAvg = !showMovingAvg;
  $("maToggleBtn").classList.toggle("active", showMovingAvg);
  renderCurveChart();
});
$("smoothToggleBtn").addEventListener("click", () => {
  smoothCurve = !smoothCurve;
  $("smoothToggleBtn").classList.toggle("active", smoothCurve);
  renderCurveChart();
});
$("resetFiltersBtn").addEventListener("click", () => {
  filterStart = "";
  filterEnd = "";
  filterStatus = "all";
  activeOnly = false;
  $("filterStart").value = "";
  $("filterEnd").value = "";
  $("filterStatus").value = "all";
  $("activeOnlyBtn").classList.remove("active");
  refreshHistory();
});
$("exportCsvBtn").addEventListener("click", exportFilteredCsv);
$("logLimit").addEventListener("change", (e) => {
  logLimit = parseInt(e.target.value, 10) || 25;
  updatePeakAndTable(historyCache.series || [], historyCache.recent || []);
});

document.querySelectorAll(".metric-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".metric-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentMetric = btn.dataset.metric;
    renderCurveChart();
  });
});

document.querySelectorAll(".daily-mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".daily-mode-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentDailyMode = btn.dataset.dmode;
    renderDailyChart();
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
