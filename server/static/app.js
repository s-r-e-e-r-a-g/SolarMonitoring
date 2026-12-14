const ARC_LEN = 386;
const CO2_KG_PER_KWH = 0.82;
const RATED_KW = 4.0;

let currentRange = "24h";
let currentMetric = "power";
let currentDailyMode = "kwh";
let currentBlendedRate = 2.79;
let compareMode = "off";
let filterStart = "";
let filterEnd = "";
let filterStatus = "all";
let activeOnly = false;
let showMovingAvg = true;
let smoothCurve = true;
let showClouds = false;
let logLimit = 25;

let historyCache = { series: [], recent: [], daily: [], stats: {}, total_points: 0 };
let latestCache = null;
let compareCache = null;
let weatherCache = null;
let settingsCache = {
  temp_warn_c: 70,
  grid_high_v: 253,
  grid_low_v: 195,
  system_cost_inr: 240000,
  kseb_cycle_start: "",
  location_name: "Kochi, Kerala",
};
let curveChart = null;
let dailyChart = null;
let deferredInstallPrompt = null;

const $ = (id) => document.getElementById(id);

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function calcKsebEnergyWithDuty(monthlyUnits) {
  const u = Math.max(0, monthlyUnits);
  if (u === 0) return 0;

  let energy = 0;
  if (u <= 250) {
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
    let rate = 9.2;
    if (u <= 300) rate = 6.75;
    else if (u <= 350) rate = 7.6;
    else if (u <= 400) rate = 7.95;
    else if (u <= 500) rate = 8.25;
    energy = u * rate;
  }
  return energy * 1.1;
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

function getDefaultBiMonthlyStart(todayKey) {
  const [yStr, mStr] = todayKey.split("-");
  const m = parseInt(mStr, 10);
  const startMonth = m % 2 === 1 ? m : m - 1;
  return `${yStr}-${String(startMonth).padStart(2, "0")}-01`;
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

  const todayKey = getTodayIST();
  const todayInr = calcDayKsebValue(d.daily_kwh || 0, prefs);
  const todayMonthPrefix = todayKey.slice(0, 7);
  const thisMonthRows = (historyCache.daily || []).filter((r) => r.date.startsWith(todayMonthPrefix));
  const trackedMonthInr =
    thisMonthRows.length > 0
      ? thisMonthRows.reduce((sum, r) => sum + calcDayKsebValue(r.daily_kwh, prefs), 0)
      : Math.round(monthKwh * blendedRate);

  // Bi-monthly KSEB cycle summary
  const cycleStart = settingsCache.kseb_cycle_start || getDefaultBiMonthlyStart(todayKey);
  const cycleRows = (historyCache.daily || []).filter((r) => r.date >= cycleStart);
  const cycleKwh = cycleRows.reduce((sum, r) => sum + (r.daily_kwh || 0), 0);
  const cycleInr = cycleRows.reduce((sum, r) => sum + calcDayKsebValue(r.daily_kwh, prefs), 0);

  // Lifetime savings & ROI payback
  const lifetimeInr = Math.round((d.total_kwh || 0) * blendedRate);
  const sysCost = Number(settingsCache.system_cost_inr) || 240000;
  const roiPct = sysCost > 0 ? Math.min(999, (lifetimeInr / sysCost) * 100) : 0;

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
  $("ksebCycleInr").textContent = `₹${cycleInr.toLocaleString("en-IN")}`;
  $("ksebCycleSub").textContent = `${cycleKwh.toFixed(1)} kWh · from ${cycleStart.slice(5)}`;
  $("ksebLifetimeInr").textContent = sysCost > 0 ? `${roiPct.toFixed(1)}%` : `₹${lifetimeInr.toLocaleString("en-IN")}`;
  $("ksebLifetimeSub").textContent =
    sysCost > 0
      ? `₹${lifetimeInr.toLocaleString("en-IN")} of ₹${Math.round(sysCost).toLocaleString("en-IN")}`
      : `${(d.total_kwh || 0).toFixed(1)} kWh total`;
  $("roiBar").style.width = `${Math.min(100, roiPct).toFixed(1)}%`;

  $("todaySavings").textContent = `Est. ₹${todayInr.toLocaleString("en-IN")} value`;
  $("co2Saved").textContent = `${((d.total_kwh || 0) / 1000).toFixed(3)} MWh · ${co2.toLocaleString("en-IN")} kg CO₂`;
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
  if (currentRange === "24h" || currentRange === "6h" || currentRange === "12h") {
    return formatTimeIST(iso);
  }
  return (
    d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short" }) +
    " " +
    formatTimeIST(iso)
  );
}

function getMinuteOfDayIST(iso) {
  const hm = formatTimeIST(iso);
  const [h, m] = hm.split(":").map((x) => parseInt(x, 10));
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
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
  const rawPvTotal = (d.pv1_w || 0) + (d.pv2_w || 0);
  const isIdleOrStandby = isSleeping || d.status_code === 0 || (rawPvTotal < 15 && d.ac_w < 120);
  const displayPvW = isSleeping ? 0 : rawPvTotal;
  const displayAcW = isIdleOrStandby ? 0 : d.ac_w;
  const displayEffPct = isIdleOrStandby ? 0 : payload.efficiency_pct;
  const ratedAcW = payload.rated_ac_w || 4000;

  // Fault / warning banner when active
  const faultBanner = $("faultBanner");
  const hasFault = !isSleeping && (d.status_code >= 3 || (d.fault_labels && d.fault_labels.length > 0));
  if (hasFault) {
    const msg = d.fault_labels?.length ? d.fault_labels.join(" · ") : `Inverter ${d.status} (code ${d.status_code})`;
    $("faultBannerText").textContent = `${msg} · Grid ${d.grid_v.toFixed(1)}V · Core ${d.temp_c.toFixed(1)}°C`;
    faultBanner.hidden = false;
  } else {
    faultBanner.hidden = true;
  }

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
  const hasPv2 = (d.pv2_w || 0) > 5 || (d.pv2_v || 0) > 15;
  $("flowPvSub").textContent = hasPv2
    ? `PV1 ${d.pv1_v.toFixed(0)}V/${d.pv1_a.toFixed(1)}A · PV2 ${d.pv2_v.toFixed(0)}V/${d.pv2_a.toFixed(1)}A`
    : `${d.pv1_v.toFixed(1)} V · ${d.pv1_a.toFixed(1)} A`;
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

function computeRollingAvg(values, windowSize = 9) {
  return values.map((_, idx) => {
    const start = Math.max(0, idx - windowSize + 1);
    const slice = values.slice(start, idx + 1);
    const sum = slice.reduce((acc, v) => acc + v, 0);
    return Number((sum / slice.length).toFixed(1));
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

function updatePeakAndTable(series, recentSource, stats) {
  let peakW = stats?.peak_ac_w ?? 0;
  let peakTs = stats?.peak_ts ?? null;
  if (!peakTs) {
    for (const p of series) {
      if ((p.ac_w || 0) >= peakW) {
        peakW = p.ac_w || 0;
        peakTs = p.ts;
      }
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
      const pvTot = (p.pv1_w || 0) + (p.pv2_w || 0);
      const eff = pvTot > 20 && p.ac_w > 0 ? `${Math.min(100, (p.ac_w / pvTot) * 100).toFixed(1)}%` : "—";
      const faultTip = p.fault_labels?.length ? ` title="${escapeHtml(p.fault_labels.join(", "))}"` : "";
      return `
      <tr>
        <td class="mono">${formatTimeSecIST(p.ts)}</td>
        <td><span class="chip ${p.status_code >= 3 ? "warn" : ""}"${faultTip}>${escapeHtml(p.status)}</span></td>
        <td class="mono">${p.pv1_v.toFixed(1)}V / ${p.pv1_a.toFixed(1)}A</td>
        <td class="mono">${Math.round(pvTot)} W</td>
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

function matchCompareSeries(targetSeries, compPoints) {
  if (!compPoints || !compPoints.length) return [];
  return targetSeries.map((p) => {
    const mod = getMinuteOfDayIST(p.ts);
    let bestPt = null;
    let bestDiff = 999;
    for (const c of compPoints) {
      const diff = Math.abs(c.mod - mod);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestPt = c;
      }
    }
    return bestPt && bestDiff <= 12 ? bestPt.ac_w : null;
  });
}

function matchCloudSeries(targetSeries) {
  const hourly = weatherCache?.hourly || [];
  if (!hourly.length) return [];
  const parsed = hourly.map((h) => ({ ms: new Date(h.ts).getTime(), cloud: h.cloud_cover }));
  return targetSeries.map((p) => {
    const tMs = new Date(p.ts).getTime();
    let best = null;
    let minDiff = Infinity;
    for (const h of parsed) {
      const diff = Math.abs(h.ms - tMs);
      if (diff < minDiff) {
        minDiff = diff;
        best = h;
      }
    }
    return best && minDiff <= 45 * 60 * 1000 ? best.cloud : null;
  });
}

function ensureCharts() {
  if (typeof echarts === "undefined") return false;
  if (!curveChart && $("curveChart")) {
    curveChart = echarts.init($("curveChart"), null, { renderer: "canvas" });
  }
  if (!dailyChart && $("dailyChart")) {
    dailyChart = echarts.init($("dailyChart"), null, { renderer: "canvas" });
    dailyChart.on("click", (params) => {
      const row = (historyCache.daily || [])[params.dataIndex];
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
    });
  }
  return Boolean(curveChart && dailyChart);
}

function renderCurveChart() {
  if (!ensureCharts()) return;
  const series = historyCache.series || [];
  const labels = series.map((p) => formatAxisLabel(p.ts));
  const smooth = smoothCurve ? 0.32 : false;
  const showSym = series.length < 20;

  let eSeries = [];
  let yAxes = [
    {
      type: "value",
      axisLabel: { color: "#94a3b8", fontSize: 11 },
      splitLine: { lineStyle: { color: "rgba(148,163,184,0.08)" } },
      scale: currentMetric !== "power" && currentMetric !== "current",
    },
  ];

  if (currentMetric === "power") {
    $("curveTitle").textContent = "Power Generation History";
    const acVals = series.map((p) => p.ac_w);
    updateCurveStatsStrip(acVals, "W", 0);
    if (historyCache.stats?.peak_ac_w != null && acVals.length) {
      $("chartStatPeak").textContent = `${Math.round(historyCache.stats.peak_ac_w)} W`;
    }
    eSeries.push({
      name: "AC Output (W)",
      type: "line",
      data: acVals,
      smooth,
      showSymbol: showSym,
      symbolSize: 5,
      lineStyle: { color: "#fbbf24", width: 2.3 },
      itemStyle: { color: "#fbbf24" },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: "rgba(245, 158, 11, 0.38)" },
          { offset: 1, color: "rgba(245, 158, 11, 0.01)" },
        ]),
      },
    });
    eSeries.push({
      name: "PV DC Input (W)",
      type: "line",
      data: series.map((p) => Number(((p.pv1_w || 0) + (p.pv2_w || 0)).toFixed(1))),
      smooth,
      showSymbol: false,
      lineStyle: { color: "#38bdf8", width: 1.7, type: "dashed" },
      itemStyle: { color: "#38bdf8" },
    });
    if (showMovingAvg && acVals.length >= 4) {
      eSeries.push({
        name: "AC Trend Avg (W)",
        type: "line",
        data: computeRollingAvg(acVals, 9),
        smooth: 0.4,
        showSymbol: false,
        lineStyle: { color: "#10b981", width: 1.8 },
        itemStyle: { color: "#10b981" },
      });
    }
    if (compareMode !== "off" && compareCache) {
      const target = compareMode === "best" ? compareCache.best : compareCache.yesterday;
      if (target && target.points?.length) {
        const compLabel =
          compareMode === "best"
            ? `Best Day (${target.date?.slice(5)} · ${target.daily_kwh} kWh)`
            : `Yesterday (${target.date?.slice(5)} · ${target.daily_kwh} kWh)`;
        eSeries.push({
          name: compLabel,
          type: "line",
          data: matchCompareSeries(series, target.points),
          smooth,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { color: "#c084fc", width: 1.8, type: "dotted" },
          itemStyle: { color: "#c084fc" },
        });
      }
    }
  } else if (currentMetric === "voltage") {
    $("curveTitle").textContent = "PV DC & Grid AC Voltage (Dual Axis)";
    const pvVals = series.map((p) => p.pv1_v);
    updateCurveStatsStrip(pvVals, "V (PV)", 1);
    const highLimit = Number(settingsCache.grid_high_v) || 253;
    yAxes = [
      {
        type: "value",
        name: "PV1 (V)",
        nameTextStyle: { color: "#38bdf8", fontSize: 11 },
        axisLabel: { color: "#38bdf8", fontSize: 11 },
        splitLine: { lineStyle: { color: "rgba(148,163,184,0.08)" } },
        scale: true,
      },
      {
        type: "value",
        name: "Grid (V)",
        position: "right",
        nameTextStyle: { color: "#34d399", fontSize: 11 },
        axisLabel: { color: "#34d399", fontSize: 11 },
        splitLine: { show: false },
        scale: true,
      },
    ];
    eSeries.push({
      name: "PV1 Voltage (V)",
      type: "line",
      yAxisIndex: 0,
      data: pvVals,
      smooth,
      showSymbol: showSym,
      lineStyle: { color: "#38bdf8", width: 2 },
      itemStyle: { color: "#38bdf8" },
    });
    eSeries.push({
      name: "Grid Voltage (V)",
      type: "line",
      yAxisIndex: 1,
      data: series.map((p) => p.grid_v),
      smooth,
      showSymbol: showSym,
      lineStyle: { color: "#10b981", width: 2 },
      itemStyle: { color: "#10b981" },
      markLine: {
        silent: true,
        symbol: "none",
        lineStyle: { color: "#fb7185", type: "dashed", width: 1.2 },
        label: { formatter: `Limit ${highLimit}V`, color: "#fda4af", fontSize: 10 },
        data: [{ yAxis: highLimit }],
      },
    });
  } else if (currentMetric === "current") {
    $("curveTitle").textContent = "PV & Grid Current History";
    const pvAmps = series.map((p) => p.pv1_a);
    updateCurveStatsStrip(pvAmps, "A (PV)", 1);
    eSeries = [
      {
        name: "PV1 Current (A)",
        type: "line",
        data: pvAmps,
        smooth,
        showSymbol: showSym,
        lineStyle: { color: "#38bdf8", width: 2 },
        itemStyle: { color: "#38bdf8" },
        areaStyle: { color: "rgba(56, 189, 248, 0.14)" },
      },
      {
        name: "Grid Current (A)",
        type: "line",
        data: series.map((p) => p.grid_a),
        smooth,
        showSymbol: showSym,
        lineStyle: { color: "#fbbf24", width: 2 },
        itemStyle: { color: "#fbbf24" },
      },
    ];
  } else if (currentMetric === "freq") {
    $("curveTitle").textContent = "Grid Frequency Stability";
    const hzVals = series.map((p) => p.grid_hz);
    updateCurveStatsStrip(hzVals.filter((v) => v > 0), "Hz", 2);
    eSeries = [
      {
        name: "Grid Frequency (Hz)",
        type: "line",
        data: hzVals,
        smooth,
        showSymbol: showSym,
        lineStyle: { color: "#34d399", width: 2 },
        itemStyle: { color: "#34d399" },
        markLine: {
          silent: true,
          symbol: "none",
          lineStyle: { color: "rgba(148,163,184,0.55)", type: "dashed" },
          label: { formatter: "50.00 Hz", color: "#94a3b8", fontSize: 10 },
          data: [{ yAxis: 50.0 }],
        },
      },
    ];
  } else {
    $("curveTitle").textContent = "Inverter Core Temperature & Output";
    const temps = series.map((p) => p.temp_c);
    updateCurveStatsStrip(temps.filter((v) => v > 0), "°C", 1);
    const tempWarn = Number(settingsCache.temp_warn_c) || 70;
    yAxes = [
      {
        type: "value",
        name: "Temp (°C)",
        nameTextStyle: { color: "#fb7185", fontSize: 11 },
        axisLabel: { color: "#fb7185", fontSize: 11 },
        splitLine: { lineStyle: { color: "rgba(148,163,184,0.08)" } },
        scale: true,
      },
      {
        type: "value",
        name: "AC (W)",
        position: "right",
        nameTextStyle: { color: "#fbbf24", fontSize: 11 },
        axisLabel: { color: "#fbbf24", fontSize: 11 },
        splitLine: { show: false },
      },
    ];
    eSeries = [
      {
        name: "Inverter Temp (°C)",
        type: "line",
        yAxisIndex: 0,
        data: temps,
        smooth,
        showSymbol: showSym,
        lineStyle: { color: "#fb7185", width: 2.1 },
        itemStyle: { color: "#fb7185" },
        areaStyle: { color: "rgba(251, 113, 133, 0.16)" },
        markLine: {
          silent: true,
          symbol: "none",
          lineStyle: { color: "#f59e0b", type: "dashed" },
          label: { formatter: `Warn ${tempWarn}°C`, color: "#fcd34d", fontSize: 10 },
          data: [{ yAxis: tempWarn }],
        },
      },
      {
        name: "AC Output (W)",
        type: "line",
        yAxisIndex: 1,
        data: series.map((p) => p.ac_w),
        smooth,
        showSymbol: false,
        lineStyle: { color: "rgba(251, 191, 36, 0.6)", width: 1.4, type: "dashed" },
        itemStyle: { color: "#fbbf24" },
      },
    ];
  }

  // Optional Open-Meteo cloud cover overlay on Power metric
  if (showClouds && currentMetric === "power" && weatherCache?.hourly?.length) {
    yAxes.push({
      type: "value",
      name: "Clouds",
      min: 0,
      max: 100,
      position: "right",
      nameLocation: "middle",
      nameGap: 36,
      nameTextStyle: { color: "#94a3b8", fontSize: 10 },
      axisLabel: { color: "#94a3b8", fontSize: 10, formatter: "{value}%" },
      splitLine: { show: false },
    });
    eSeries.push({
      name: "Cloud Cover (%)",
      type: "line",
      yAxisIndex: yAxes.length - 1,
      data: matchCloudSeries(series),
      smooth: 0.4,
      showSymbol: false,
      lineStyle: { color: "rgba(148, 163, 184, 0.55)", width: 1.2 },
      itemStyle: { color: "#94a3b8" },
      areaStyle: { color: "rgba(148, 163, 184, 0.11)" },
    });
  }

  curveChart.setOption(
    {
      animationDuration: 350,
      grid: { top: 44, left: 46, right: yAxes.length > 1 ? 52 : 16, bottom: 48 },
      legend: {
        top: 0,
        textStyle: { color: "#cbd5e1", fontSize: 11 },
        itemWidth: 14,
        itemHeight: 8,
      },
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(8, 13, 25, 0.95)",
        borderColor: "rgba(148, 163, 184, 0.28)",
        textStyle: { color: "#f8fafc", fontSize: 12 },
        axisPointer: { type: "cross", label: { backgroundColor: "#1e293b" } },
        formatter: (params) => {
          if (!params || !params.length) return "";
          const idx = params[0].dataIndex;
          const p = series[idx];
          const lines = [`<b>${escapeHtml(params[0].axisValue)}</b>`];
          for (const item of params) {
            if (item.value == null) continue;
            lines.push(`${item.marker} ${escapeHtml(item.seriesName)}: <b>${item.value}</b>`);
          }
          if (p) {
            const pvTot = (p.pv1_w || 0) + (p.pv2_w || 0);
            const eff = pvTot > 20 ? `${Math.min(100, (p.ac_w / pvTot) * 100).toFixed(1)}%` : "—";
            lines.push(
              `<span style="color:#94a3b8">Status: ${escapeHtml(p.status)} · Eff: ${eff} · Today: ${p.daily_kwh.toFixed(1)} kWh</span>`
            );
          }
          return lines.join("<br/>");
        },
      },
      dataZoom: [
        { type: "inside", xAxisIndex: 0 },
        {
          type: "slider",
          xAxisIndex: 0,
          height: 16,
          bottom: 6,
          borderColor: "rgba(148,163,184,0.18)",
          backgroundColor: "rgba(8,13,25,0.7)",
          fillerColor: "rgba(245,158,11,0.18)",
          handleStyle: { color: "#fbbf24" },
          textStyle: { color: "#94a3b8", fontSize: 10 },
        },
      ],
      xAxis: {
        type: "category",
        data: labels,
        boundaryGap: false,
        axisLabel: { color: "#64748b", fontSize: 11 },
        axisLine: { lineStyle: { color: "rgba(148,163,184,0.16)" } },
      },
      yAxis: yAxes,
      series: eSeries,
    },
    true
  );
}

function renderDailyChart() {
  if (!ensureCharts()) return;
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

  const gradTop = mode === "inr" ? "rgba(245, 158, 11, 0.92)" : mode === "peak" ? "rgba(56, 189, 248, 0.92)" : "rgba(16, 185, 129, 0.92)";
  const gradBot = mode === "inr" ? "rgba(245, 158, 11, 0.24)" : mode === "peak" ? "rgba(56, 189, 248, 0.24)" : "rgba(16, 185, 129, 0.24)";
  const defaultGrad = new echarts.graphic.LinearGradient(0, 0, 0, 1, [
    { offset: 0, color: gradTop },
    { offset: 1, color: gradBot },
  ]);

  dailyChart.setOption(
    {
      animationDuration: 350,
      grid: { top: 20, left: 42, right: 14, bottom: 26 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: "rgba(8, 13, 25, 0.95)",
        borderColor: "rgba(148, 163, 184, 0.28)",
        textStyle: { color: "#f8fafc", fontSize: 12 },
        formatter: (params) => {
          const idx = params?.[0]?.dataIndex;
          const row = daily[idx];
          if (!row) return "";
          const valInr = calcDayKsebValue(row.daily_kwh, prefs);
          return [
            `<b>${row.date}</b>`,
            `Yield: <b>${row.daily_kwh.toFixed(1)} kWh</b> · Est: <b>₹${valInr}</b>`,
            `Peak: ${Math.round(row.peak_ac_w).toLocaleString("en-IN")} W · Max Temp: ${(row.max_temp_c ?? row.avg_temp_c).toFixed(1)} °C`,
            `<span style="color:#94a3b8">Click bar to filter this day</span>`,
          ].join("<br/>");
        },
      },
      xAxis: {
        type: "category",
        data: daily.map((d) => d.date.slice(5)),
        axisLabel: { color: "#94a3b8", fontSize: 11 },
        axisLine: { lineStyle: { color: "rgba(148,163,184,0.16)" } },
      },
      yAxis: {
        type: "value",
        axisLabel: { color: "#94a3b8", fontSize: 11 },
        splitLine: { lineStyle: { color: "rgba(148,163,184,0.08)" } },
      },
      series: [
        {
          type: "bar",
          barMaxWidth: 34,
          data: values.map((v, i) => {
            const row = daily[i];
            const selected = filterStart && filterStart === row.date && filterEnd === row.date;
            return {
              value: v,
              itemStyle: {
                color: selected ? "#fde047" : defaultGrad,
                borderRadius: [7, 7, 0, 0],
              },
            };
          }),
          markLine:
            avg > 0
              ? {
                  silent: true,
                  symbol: "none",
                  lineStyle: { color: "#94a3b8", type: "dashed", width: 1.3 },
                  label: {
                    formatter: mode === "inr" ? `Avg ₹${Math.round(avg)}` : `Avg ${avg.toFixed(1)}`,
                    color: "#cbd5e1",
                    fontSize: 10,
                    position: "insideEndTop",
                  },
                  data: [{ yAxis: Number(avg.toFixed(1)) }],
                }
              : undefined,
        },
      ],
    },
    true
  );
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
  const spikes = s.high_grid_v_count || 0;
  const faults = s.alert_count || 0;
  const spikeEl = $("diagGridSpikes");
  spikeEl.textContent = `${spikes} spike${spikes === 1 ? "" : "s"} (≥250V) · ${faults} fault${faults === 1 ? "" : "s"}`;
  spikeEl.style.color = spikes > 0 || faults > 0 ? "#fda4af" : "";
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
      updatePeakAndTable(historyCache.series || [], historyCache.recent || [], historyCache.stats);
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

async function refreshCompare() {
  try {
    const res = await fetch("/api/compare");
    if (res.ok) {
      compareCache = await res.json();
      if (compareMode !== "off") renderCurveChart();
    }
  } catch (err) {
    console.error("compare fetch failed", err);
  }
}

async function fetchBrowserOpenMeteo(lat, lon) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    "&hourly=cloud_cover,shortwave_radiation,temperature_2m" +
    "&current=cloud_cover,temperature_2m,weather_code,shortwave_radiation" +
    "&timezone=Asia%2FKolkata&past_days=2&forecast_days=1";
  const res = await fetch(url);
  if (!res.ok) return null;
  const raw = await res.json();
  const cur = raw.current || {};
  const wcode = Number(cur.weather_code || 0);
  const label = wcode === 0 ? "Clear Sky" : wcode <= 2 ? "Partly Cloudy" : wcode === 3 ? "Overcast" : "Rain / Clouds";
  const times = raw.hourly?.time || [];
  const clouds = raw.hourly?.cloud_cover || [];
  const rads = raw.hourly?.shortwave_radiation || [];
  const temps = raw.hourly?.temperature_2m || [];
  const hourly = times.map((t, i) => ({
    ts: new Date(`${t}+05:30`).toISOString(),
    time_ist: t,
    cloud_cover: clouds[i] ?? null,
    shortwave_w_m2: rads[i] ?? null,
    temp_c: temps[i] ?? null,
  }));
  return {
    ok: true,
    provider: "open-meteo-client",
    current: {
      cloud_cover: cur.cloud_cover ?? 0,
      temp_c: cur.temperature_2m ?? 0,
      shortwave_w_m2: cur.shortwave_radiation ?? 0,
      weather_label: label,
    },
    hourly,
  };
}

async function refreshWeather() {
  try {
    const res = await fetch("/api/weather");
    let w = res.ok ? await res.json() : { ok: false };
    if (!w.ok || w.provider === "met.no") {
      try {
        const lat = Number(settingsCache.latitude) || 10.0159;
        const lon = Number(settingsCache.longitude) || 76.3419;
        const clientW = await fetchBrowserOpenMeteo(lat, lon);
        if (clientW?.ok) w = clientW;
      } catch (_) {}
    }
    weatherCache = w;
    if (w.ok && w.current) {
      const c = w.current;
      const rad = Math.round(c.shortwave_w_m2 || 0);
      const icon = c.cloud_cover > 50 ? "☁" : c.cloud_cover > 20 ? "⛅" : "☀";
      $("weatherChip").textContent =
        rad > 10
          ? `${icon} ${c.cloud_cover}% · ${rad} W/m² · ${Math.round(c.temp_c)}°C`
          : `${icon} ${c.weather_label} · ${Math.round(c.temp_c)}°C`;
    } else {
      $("weatherChip").textContent = "☁ Weather n/a";
    }
    if (showClouds) renderCurveChart();
  } catch (_) {}
}

async function loadSettings() {
  try {
    const res = await fetch("/api/settings");
    if (!res.ok) return;
    const cfg = await res.json();
    settingsCache = { ...settingsCache, ...cfg };
    $("cfgAlertsEnabled").checked = cfg.alerts_enabled !== false;
    $("cfgGridOutageAlert").checked = cfg.grid_outage_alert !== false;
    $("cfgSummaryEnabled").checked = cfg.daily_summary_enabled !== false;
    $("cfgMissedSunrise").checked = Boolean(cfg.missed_sunrise_enabled);
    $("cfgNtfyTopic").value = cfg.ntfy_topic || "";
    $("cfgSummaryHour").value = cfg.summary_hour_ist ?? 18;
    $("cfgSummaryMin").value = cfg.summary_minute_ist ?? 30;
    $("cfgTgToken").value = "";
    $("cfgTgHint").textContent = cfg.has_telegram_token
      ? `Saved token (${cfg.telegram_token_preview})`
      : "Not configured";
    $("cfgTgChatId").value = cfg.telegram_chat_id || "";
    $("cfgTempWarn").value = cfg.temp_warn_c ?? 70;
    $("cfgGridHigh").value = cfg.grid_high_v ?? 253;
    $("cfgGridLow").value = cfg.grid_low_v ?? 195;
    $("cfgLocName").value = cfg.location_name || "Kochi, Kerala";
    $("cfgLat").value = cfg.latitude ?? 10.0159;
    $("cfgLon").value = cfg.longitude ?? 76.3419;
    $("cfgSysCost").value = cfg.system_cost_inr ?? 240000;
    $("cfgCycleStart").value = cfg.kseb_cycle_start || "";
    updateKsebCalculator(latestCache);
    renderCurveChart();
  } catch (_) {}
}

async function loadAlertLog() {
  try {
    const res = await fetch("/api/alerts/log");
    if (!res.ok) return;
    const data = await res.json();
    const box = $("alertLogBox");
    if (!data.log?.length) {
      box.innerHTML = "No alerts dispatched yet.";
      return;
    }
    box.innerHTML = data.log
      .map(
        (item) => `
        <div class="alert-log-item">
          <b>${escapeHtml(item.title)}</b> · ${formatTimeSecIST(item.ts)} ·
          <span style="color:${item.ok ? "#6ee7b7" : "#fda4af"}">${item.ok ? "Delivered" : "Failed"}</span>
          <div>${escapeHtml(item.message).replace(/\n/g, " · ")}</div>
        </div>`
      )
      .join("");
  } catch (_) {}
}

function exportFilteredCsv() {
  const rows = historyCache.series || [];
  if (!rows.length) return;
  const header = "ts_utc,status,pv1_v,pv1_a,pv1_w,pv2_v,pv2_a,pv2_w,grid_v,grid_a,grid_hz,ac_w,daily_kwh,total_kwh,temp_c";
  const lines = rows.map((r) =>
    [
      r.ts, r.status, r.pv1_v, r.pv1_a, r.pv1_w,
      r.pv2_v || 0, r.pv2_a || 0, r.pv2_w || 0,
      r.grid_v, r.grid_a, r.grid_hz, r.ac_w, r.daily_kwh, r.total_kwh, r.temp_c,
    ].join(",")
  );
  const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `solar-telemetry-${filterStart || currentRange}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function exportDailyLedgerCsv() {
  const daily = historyCache.daily || [];
  if (!daily.length) return;
  const prefs = getKsebPrefs();
  const header = "date_ist,daily_kwh,yield_per_kwp,peak_ac_w,avg_temp_c,max_temp_c,overvolt_events,est_value_inr,co2_kg";
  const lines = daily.map((d) => {
    const inr = calcDayKsebValue(d.daily_kwh, prefs);
    const co2 = ((d.daily_kwh || 0) * CO2_KG_PER_KWH).toFixed(1);
    return [
      d.date,
      d.daily_kwh.toFixed(1),
      (d.daily_kwh / RATED_KW).toFixed(2),
      Math.round(d.peak_ac_w),
      d.avg_temp_c.toFixed(1),
      (d.max_temp_c ?? d.avg_temp_c).toFixed(1),
      d.overvolt_count || 0,
      inr,
      co2,
    ].join(",");
  });
  const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `solar-daily-ledger-${getTodayIST()}.csv`;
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

function syncKsebToBackend() {
  const prefs = getKsebPrefs();
  fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kseb_usage_kwh: prefs.usage, kseb_surplus_rate: prefs.surplusRate }),
  }).catch(() => {});
}

// Settings modal events
function openSettingsModal() {
  $("settingsModal").hidden = false;
  $("settingsStatus").textContent = "";
  loadSettings();
  loadAlertLog();
}
function closeSettingsModal() {
  $("settingsModal").hidden = true;
}

$("settingsBtn").addEventListener("click", openSettingsModal);
$("weatherChip").addEventListener("click", openSettingsModal);
$("closeSettingsBtn").addEventListener("click", closeSettingsModal);
$("settingsModal").addEventListener("click", (e) => {
  if (e.target === $("settingsModal")) closeSettingsModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("settingsModal").hidden) closeSettingsModal();
});

document.querySelectorAll(".city-preset").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("cfgLocName").value = btn.dataset.name;
    $("cfgLat").value = btn.dataset.lat;
    $("cfgLon").value = btn.dataset.lon;
  });
});

async function persistSettingsForm(silent = false) {
  if (!silent) $("settingsStatus").textContent = "Saving…";
  const body = {
    alerts_enabled: $("cfgAlertsEnabled").checked,
    grid_outage_alert: $("cfgGridOutageAlert").checked,
    daily_summary_enabled: $("cfgSummaryEnabled").checked,
    missed_sunrise_enabled: $("cfgMissedSunrise").checked,
    ntfy_topic: $("cfgNtfyTopic").value.trim(),
    summary_hour_ist: parseInt($("cfgSummaryHour").value, 10) || 18,
    summary_minute_ist: parseInt($("cfgSummaryMin").value, 10) || 30,
    telegram_chat_id: $("cfgTgChatId").value.trim(),
    temp_warn_c: parseFloat($("cfgTempWarn").value) || 70,
    grid_high_v: parseFloat($("cfgGridHigh").value) || 253,
    grid_low_v: parseFloat($("cfgGridLow").value) || 195,
    location_name: $("cfgLocName").value.trim() || "Kochi, Kerala",
    latitude: parseFloat($("cfgLat").value) || 10.0159,
    longitude: parseFloat($("cfgLon").value) || 76.3419,
    system_cost_inr: parseFloat($("cfgSysCost").value) || 0,
    kseb_cycle_start: $("cfgCycleStart").value || "",
  };
  const tok = $("cfgTgToken").value.trim();
  if (tok) body.telegram_bot_token = tok;

  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const json = await res.json();
      settingsCache = { ...settingsCache, ...json.settings };
      if (!silent) $("settingsStatus").textContent = "Saved!";
      if (tok) {
        $("cfgTgToken").value = "";
        $("cfgTgHint").textContent = json.settings.has_telegram_token
          ? `Saved token (${json.settings.telegram_token_preview})`
          : "Not configured";
      }
      refreshWeather();
      updateKsebCalculator(latestCache);
      renderCurveChart();
      return true;
    }
    if (!silent) $("settingsStatus").textContent = "Save failed";
  } catch (_) {
    if (!silent) $("settingsStatus").textContent = "Network error";
  }
  return false;
}

$("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await persistSettingsForm(false);
});

$("detectChatIdBtn").addEventListener("click", async () => {
  $("settingsStatus").textContent = "Checking Telegram bot…";
  try {
    const tok = $("cfgTgToken").value.trim();
    const res = await fetch("/api/alerts/telegram-detect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(tok ? { bot_token: tok } : {}),
    });
    const data = await res.json();
    if (data.ok) {
      $("cfgTgChatId").value = data.chat_id;
      $("settingsStatus").textContent = `Detected Chat ID ${data.chat_id} (${data.label}) — saved!`;
      loadSettings();
    } else {
      $("settingsStatus").textContent = data.detail || "Could not detect Chat ID";
    }
  } catch (_) {
    $("settingsStatus").textContent = "Error querying Telegram";
  }
});

$("testAlertBtn").addEventListener("click", async () => {
  $("settingsStatus").textContent = "Saving & sending test…";
  await persistSettingsForm(true);
  try {
    const res = await fetch("/api/alerts/test", { method: "POST" });
    const data = await res.json();
    $("settingsStatus").textContent = data.ok ? `Delivered (${data.detail})` : data.detail || "Delivery failed";
    loadAlertLog();
  } catch (_) {
    $("settingsStatus").textContent = "Error sending test";
  }
});

$("summaryNowBtn").addEventListener("click", async () => {
  $("settingsStatus").textContent = "Saving & sending summary…";
  await persistSettingsForm(true);
  try {
    const res = await fetch("/api/alerts/summary-now", { method: "POST" });
    const data = await res.json();
    $("settingsStatus").textContent = data.ok ? `Summary sent (${data.detail})` : data.detail || "Delivery failed";
    loadAlertLog();
  } catch (_) {
    $("settingsStatus").textContent = "Error sending summary";
  }
});

// KSEB inputs
const initPrefs = getKsebPrefs();
$("ksebUsage").value = initPrefs.usage;
$("ksebSurplusRate").value = String(initPrefs.surplusRate);
if (initPrefs.monthGenOverride) $("ksebMonthGen").value = initPrefs.monthGenOverride;

let ksebSyncTimer = null;
$("ksebUsage").addEventListener("input", (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v) && v > 0) {
    localStorage.setItem("kseb_usage", String(v));
    updateKsebCalculator(latestCache);
    clearTimeout(ksebSyncTimer);
    ksebSyncTimer = setTimeout(syncKsebToBackend, 800);
  }
});
$("ksebSurplusRate").addEventListener("change", (e) => {
  localStorage.setItem("kseb_surplus_rate", e.target.value);
  updateKsebCalculator(latestCache);
  syncKsebToBackend();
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
  refreshWeather();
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
$("cloudToggleBtn").addEventListener("click", () => {
  showClouds = !showClouds;
  $("cloudToggleBtn").classList.toggle("active", showClouds);
  if (showClouds && !weatherCache) refreshWeather();
  else renderCurveChart();
});
$("compareSelect").addEventListener("change", (e) => {
  compareMode = e.target.value;
  if (compareMode !== "off" && !compareCache) refreshCompare();
  else renderCurveChart();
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
$("exportDailyCsvBtn").addEventListener("click", exportDailyLedgerCsv);
$("logLimit").addEventListener("change", (e) => {
  logLimit = parseInt(e.target.value, 10) || 25;
  updatePeakAndTable(historyCache.series || [], historyCache.recent || [], historyCache.stats);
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

// Responsive chart resize
window.addEventListener("resize", () => {
  curveChart?.resize();
  dailyChart?.resize();
});
if (typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => {
    curveChart?.resize();
    dailyChart?.resize();
  });
  document.querySelectorAll(".chart-box").forEach((el) => ro.observe(el));
}

// PWA service worker + install prompt
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  $("installAppBtn").hidden = false;
});
$("installAppBtn").addEventListener("click", async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice.catch(() => {});
  deferredInstallPrompt = null;
  $("installAppBtn").hidden = true;
});

loadSettings();
refreshHealth();
refreshLatest();
refreshHistory();
refreshCompare();
refreshWeather();

setInterval(refreshLatest, 10000);
setInterval(() => {
  refreshHistory();
  refreshHealth();
}, 30000);
setInterval(() => {
  refreshWeather();
  refreshCompare();
}, 300000);
