"""Render + MongoDB backend and web dashboard for UTL GT-4-GXS1 solar telemetry."""

from __future__ import annotations

import asyncio
import os
import time
from collections import deque
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import BackgroundTasks, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from pymongo import DESCENDING, MongoClient

try:
    from solar_services import (
        IST,
        calc_day_kseb_value,
        decode_fault_flags,
        default_settings,
        detect_telegram_chat_id,
        fetch_open_meteo,
        mask_settings_for_client,
        send_notifications,
    )
except ImportError:
    from server.solar_services import (
        IST,
        calc_day_kseb_value,
        decode_fault_flags,
        default_settings,
        detect_telegram_chat_id,
        fetch_open_meteo,
        mask_settings_for_client,
        send_notifications,
    )

load_dotenv()

STATIC_DIR = Path(__file__).parent / "static"
RATED_AC_WATTS = 4000.0
ALERT_COOLDOWN_SECONDS = 1800.0

MONGODB_URI = os.getenv("MONGODB_URI", "").strip()
MONGODB_DB = os.getenv("MONGODB_DB", "solar_monitoring").strip() or "solar_monitoring"
INGEST_API_KEY = os.getenv("INGEST_API_KEY", "").strip()

mongo_client: MongoClient | None = None
telemetry_col = None
settings_col = None
alert_state_col = None

memory_store: deque[dict[str, Any]] = deque(maxlen=5000)
_memory_settings: dict[str, Any] = default_settings()
_memory_alert_state: dict[str, Any] = {
    "cooldowns": {},
    "last_summary_date": "",
    "last_missed_sunrise_date": "",
    "log": [],
}
_month_cache: dict[str, Any] = {"expires": 0.0, "month_kwh": 0.0, "month_days": 0}
_last_schedule_check_mono = 0.0


class TelemetryIn(BaseModel):
    """Telemetry payload posted by ESP32-C3 or solar_read.py."""

    ts: int | float | str | None = None
    serial: str = Field(default="2606089015", max_length=32)
    status_code: int = 0
    status: str = Field(default="Unknown", max_length=24)
    fault_w1: int = 0
    fault_w2: int = 0
    pv1_v: float = 0.0
    pv1_a: float = 0.0
    pv1_w: float = 0.0
    pv2_v: float = 0.0
    pv2_a: float = 0.0
    pv2_w: float = 0.0
    grid_v: float = 0.0
    grid_a: float = 0.0
    grid_hz: float = 0.0
    ac_w: float = 0.0
    daily_kwh: float = 0.0
    total_kwh: float = 0.0
    temp_c: float = 0.0


class BatchTelemetryIn(BaseModel):
    """Batch of queued telemetry readings flushed after an outage."""

    items: list[TelemetryIn] = Field(default_factory=list, max_length=200)


class SettingsIn(BaseModel):
    """User-editable alert thresholds, notification channels, weather location, and KSEB/ROI config."""

    ntfy_topic: str | None = None
    telegram_bot_token: str | None = None
    telegram_chat_id: str | None = None
    clear_telegram_token: bool = False
    alerts_enabled: bool | None = None
    grid_outage_alert: bool | None = None
    daily_summary_enabled: bool | None = None
    summary_hour_ist: int | None = Field(default=None, ge=16, le=22)
    summary_minute_ist: int | None = Field(default=None, ge=0, le=59)
    missed_sunrise_enabled: bool | None = None
    temp_warn_c: float | None = Field(default=None, ge=40.0, le=95.0)
    grid_high_v: float | None = Field(default=None, ge=240.0, le=275.0)
    grid_low_v: float | None = Field(default=None, ge=150.0, le=220.0)
    latitude: float | None = Field(default=None, ge=-90.0, le=90.0)
    longitude: float | None = Field(default=None, ge=-180.0, le=180.0)
    location_name: str | None = Field(default=None, max_length=64)
    system_cost_inr: float | None = Field(default=None, ge=0.0, le=5000000.0)
    kseb_cycle_start: str | None = Field(default=None, max_length=10)
    kseb_usage_kwh: float | None = Field(default=None, ge=10.0, le=5000.0)
    kseb_surplus_rate: float | None = Field(default=None, ge=0.5, le=20.0)


async def _background_scheduler_loop():
    """Periodically check evening summary and missed-sunrise alerts while server is awake."""
    while True:
        with suppress(Exception):
            await asyncio.to_thread(_run_scheduled_checks)
        await asyncio.sleep(300)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize MongoDB connection, indexes, and periodic alert scheduler."""
    global mongo_client, telemetry_col, settings_col, alert_state_col
    if MONGODB_URI:
        mongo_client = MongoClient(MONGODB_URI, serverSelectionTimeoutMS=5000)
        db = mongo_client[MONGODB_DB]
        telemetry_col = db["telemetry"]
        settings_col = db["app_settings"]
        alert_state_col = db["alert_state"]
        telemetry_col.create_index([("ts", DESCENDING)])
    bg_task = asyncio.create_task(_background_scheduler_loop())
    yield
    bg_task.cancel()
    with suppress(asyncio.CancelledError):
        await bg_task
    if mongo_client is not None:
        mongo_client.close()


app = FastAPI(title="Solar Monitoring Server", lifespan=lifespan)


@app.middleware("http")
async def disable_static_cache(request, call_next):
    """Prevent stale HTML/CSS/JS mismatches across Render deployments."""
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, max-age=0"
    return response


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def _load_settings() -> dict[str, Any]:
    """Load effective settings merged with defaults."""
    base = default_settings()
    if settings_col is not None:
        doc = settings_col.find_one({"_id": "default"}, {"_id": 0})
        if doc:
            for k, v in doc.items():
                if v is not None:
                    base[k] = v
    else:
        for k, v in _memory_settings.items():
            if v is not None:
                base[k] = v
    return base


def _save_settings(payload: SettingsIn) -> dict[str, Any]:
    """Persist settings updates into MongoDB or memory."""
    cur = _load_settings()
    updates = payload.model_dump(exclude_none=True, exclude={"clear_telegram_token"})
    if payload.clear_telegram_token:
        updates["telegram_bot_token"] = ""
    elif "telegram_bot_token" in updates:
        tok = str(updates["telegram_bot_token"]).strip()
        if not tok or "..." in tok or tok == "****":
            updates.pop("telegram_bot_token")
        else:
            updates["telegram_bot_token"] = tok
    cur.update(updates)
    if settings_col is not None:
        settings_col.update_one({"_id": "default"}, {"$set": cur}, upsert=True)
    else:
        _memory_settings.update(cur)
    return cur


def _load_alert_state() -> dict[str, Any]:
    """Load persisted alert cooldowns, daily dispatch markers, and recent alert log."""
    base = {
        "cooldowns": {},
        "last_summary_date": "",
        "last_missed_sunrise_date": "",
        "grid_outage_active": False,
        "grid_outage_started_epoch": 0.0,
        "log": [],
    }
    if alert_state_col is not None:
        doc = alert_state_col.find_one({"_id": "state"}, {"_id": 0})
        if doc:
            base.update(doc)
    else:
        base.update(_memory_alert_state)
    return base


def _save_alert_state(state: dict[str, Any]) -> None:
    """Persist updated alert state."""
    state["log"] = list(state.get("log", []))[-25:]
    if alert_state_col is not None:
        alert_state_col.update_one({"_id": "state"}, {"$set": state}, upsert=True)
    else:
        _memory_alert_state.clear()
        _memory_alert_state.update(state)


def _record_and_send_alert(
    cfg: dict[str, Any],
    state: dict[str, Any],
    alert_key: str,
    title: str,
    message: str,
    priority: str = "default",
    tags: str = "warning",
    respect_cooldown: bool = True,
) -> list[dict[str, Any]]:
    """Send notifications for an alert if outside cooldown and record in recent log."""
    now_epoch = time.time()
    cooldowns = state.setdefault("cooldowns", {})
    if respect_cooldown and (now_epoch - float(cooldowns.get(alert_key, 0.0))) < ALERT_COOLDOWN_SECONDS:
        return []

    results = send_notifications(cfg, title, message, priority=priority, tags=tags)
    if not results:
        return []

    if any(r.get("ok") for r in results):
        cooldowns[alert_key] = now_epoch
    state.setdefault("log", []).append(
        {
            "ts": datetime.now(timezone.utc).isoformat(),
            "key": alert_key,
            "title": title,
            "message": message,
            "ok": any(r.get("ok") for r in results),
            "channels": results,
        }
    )
    _save_alert_state(state)
    return results


def _evaluate_ingest_alerts(doc: dict[str, Any]) -> None:
    """Evaluate threshold alerts after a live reading arrives."""
    cfg = _load_settings()
    if not cfg.get("alerts_enabled", True):
        return
    has_channel = bool(cfg.get("ntfy_topic")) or (bool(cfg.get("telegram_bot_token")) and bool(cfg.get("telegram_chat_id")))
    if not has_channel:
        return

    state = _load_alert_state()
    sc = int(doc.get("status_code", 0) or 0)
    fault_w1 = int(doc.get("fault_w1", 0) or 0)
    fault_w2 = int(doc.get("fault_w2", 0) or 0)
    faults = decode_fault_flags(fault_w1, fault_w2)
    temp_c = float(doc.get("temp_c", 0.0) or 0.0)
    grid_v = float(doc.get("grid_v", 0.0) or 0.0)
    pv1_v = float(doc.get("pv1_v", 0.0) or 0.0)
    ac_w = _effective_ac_w(doc)
    ts_str = datetime.now(IST).strftime("%H:%M IST")

    grid_high = float(cfg.get("grid_high_v", 253.0) or 253.0)
    grid_low = float(cfg.get("grid_low_v", 195.0) or 195.0)
    is_grid_outage = grid_v <= 10.0 and (sc >= 2 or pv1_v >= 120.0)

    if is_grid_outage:
        if not state.get("grid_outage_active"):
            state["grid_outage_active"] = True
            state["grid_outage_started_epoch"] = time.time()
            _save_alert_state(state)
        if cfg.get("grid_outage_alert", True):
            extra = f"\nFault: {', '.join(faults)}" if faults else ""
            _record_and_send_alert(
                cfg,
                state,
                "grid_outage",
                f"No Electricity: Grid Outage ({grid_v:.1f} V)",
                f"No AC grid voltage detected ({grid_v:.1f} V, Status: {doc.get('status', 'Fault')}).{extra}\nPV DC: {pv1_v:.1f} V | Temp: {temp_c:.1f} C\nTime: {ts_str}",
                priority="urgent",
                tags="electric_plug,warning",
            )
    elif state.get("grid_outage_active") and grid_v >= grid_low:
        started = float(state.get("grid_outage_started_epoch", 0.0) or 0.0)
        mins = max(1, round((time.time() - started) / 60.0)) if started > 0 else 0
        state["grid_outage_active"] = False
        state["grid_outage_started_epoch"] = 0.0
        _save_alert_state(state)
        if cfg.get("grid_outage_alert", True):
            dur_note = f" after ~{mins} min outage" if mins > 0 else ""
            _record_and_send_alert(
                cfg,
                state,
                "grid_restored",
                f"Electricity Restored ({grid_v:.1f} V)",
                f"KSEB grid power is back at {grid_v:.1f} V{dur_note} ({ts_str}).",
                priority="default",
                tags="white_check_mark,zap",
                respect_cooldown=False,
            )

    if (sc >= 3 or faults) and not (is_grid_outage and not faults):
        detail = ", ".join(faults) if faults else f"Status={doc.get('status', 'Alert')} ({sc})"
        _record_and_send_alert(
            cfg,
            state,
            f"inverter_fault_{sc}_{fault_w1}_{fault_w2}",
            f"Solar Inverter {doc.get('status', 'Alert')}",
            f"{detail}\nAC: {ac_w:.0f} W | Grid: {grid_v:.1f} V | Temp: {temp_c:.1f} C\nTime: {ts_str}",
            priority="high",
            tags="rotating_light",
        )

    temp_warn = float(cfg.get("temp_warn_c", 70.0) or 70.0)
    if temp_c >= temp_warn:
        _record_and_send_alert(
            cfg,
            state,
            "high_temp",
            f"High Inverter Temp ({temp_c:.1f} C)",
            f"Core temperature reached {temp_c:.1f} C (threshold {temp_warn:.1f} C) at {ac_w:.0f} W ({ts_str}).",
            priority="high",
            tags="thermometer",
        )

    if grid_v >= grid_high:
        _record_and_send_alert(
            cfg,
            state,
            "grid_overvoltage",
            f"Grid Over-Voltage ({grid_v:.1f} V)",
            f"KSEB feeder voltage hit {grid_v:.1f} V (>= {grid_high:.0f} V) at {ts_str}. Inverter may derate/trip.",
            priority="high",
            tags="zap",
        )
    elif 10.0 < grid_v <= grid_low and (sc >= 2 or ac_w > 20.0):
        _record_and_send_alert(
            cfg,
            state,
            "grid_undervoltage",
            f"Grid Under-Voltage ({grid_v:.1f} V)",
            f"KSEB feeder dropped to {grid_v:.1f} V (<= {grid_low:.0f} V) at {ts_str}.",
            priority="high",
            tags="zap",
        )


def _get_today_summary_metrics(today_key: str) -> dict[str, Any]:
    """Gather today's solar yield, peak output, and monthly totals for notifications."""
    today_start_utc = datetime.strptime(today_key, "%Y-%m-%d").replace(tzinfo=IST).astimezone(timezone.utc)
    if telemetry_col is not None:
        docs = list(telemetry_col.find({"ts": {"$gte": today_start_utc}}, {"_id": 0}).sort("ts", 1))
    else:
        docs = sorted((d for d in memory_store if d["ts"] >= today_start_utc), key=lambda d: d["ts"])
    daily_rows = _aggregate_daily(docs)
    row = daily_rows[-1] if daily_rows else {"daily_kwh": 0.0, "peak_ac_w": 0.0, "max_temp_c": 0.0}
    month_kwh, month_days = _get_month_summary()
    return {
        "today_kwh": float(row.get("daily_kwh", 0.0)),
        "peak_ac_w": float(row.get("peak_ac_w", 0.0)),
        "max_temp_c": float(row.get("max_temp_c", 0.0)),
        "active_samples": sum(1 for d in docs if float(d.get("ac_w", 0.0)) > 20.0),
        "month_kwh": month_kwh,
        "month_days": month_days,
    }


def _dispatch_daily_summary(cfg: dict[str, Any], state: dict[str, Any], force: bool = False) -> list[dict[str, Any]]:
    """Build and send today's evening KSEB generation summary."""
    now_ist = datetime.now(IST)
    today_key = now_ist.strftime("%Y-%m-%d")
    if not force and state.get("last_summary_date") == today_key:
        return []

    m = _get_today_summary_metrics(today_key)
    usage = float(cfg.get("kseb_usage_kwh", 220.0) or 220.0)
    surplus_rate = float(cfg.get("kseb_surplus_rate", 2.79) or 2.79)
    today_inr = calc_day_kseb_value(m["today_kwh"], usage, surplus_rate)
    co2_kg = round(m["today_kwh"] * 0.82, 1)

    msg = (
        f"Date: {today_key}\n"
        f"Today's Harvest: {m['today_kwh']:.1f} kWh (Est. Rs {today_inr})\n"
        f"Peak Output: {m['peak_ac_w']:.0f} W | Max Core Temp: {m['max_temp_c']:.1f} C\n"
        f"Month-to-date: {m['month_kwh']:.1f} kWh across {m['month_days']} day(s)\n"
        f"CO2 Offset: {co2_kg} kg"
    )
    results = _record_and_send_alert(
        cfg,
        state,
        f"daily_summary_{today_key}" if not force else "daily_summary_manual",
        f"Solar Daily Summary: {m['today_kwh']:.1f} kWh (Rs {today_inr})",
        msg,
        priority="default",
        tags="sunny",
        respect_cooldown=False,
    )
    if any(r.get("ok") for r in results) and not force:
        state["last_summary_date"] = today_key
        _save_alert_state(state)
    return results


def _run_scheduled_checks() -> None:
    """Evaluate evening summary and missed-sunrise schedules once per period."""
    cfg = _load_settings()
    has_channel = bool(cfg.get("ntfy_topic")) or (bool(cfg.get("telegram_bot_token")) and bool(cfg.get("telegram_chat_id")))
    if not has_channel:
        return

    now_ist = datetime.now(IST)
    today_key = now_ist.strftime("%Y-%m-%d")
    state = _load_alert_state()

    if cfg.get("daily_summary_enabled", True) and state.get("last_summary_date") != today_key:
        sh = int(cfg.get("summary_hour_ist", 18) or 18)
        sm = int(cfg.get("summary_minute_ist", 30) or 30)
        cooldowns = state.setdefault("cooldowns", {})
        last_try = float(cooldowns.get("daily_summary_attempt", 0.0) or 0.0)
        if (now_ist.hour, now_ist.minute) >= (sh, sm) and (time.time() - last_try) >= 900.0:
            cooldowns["daily_summary_attempt"] = time.time()
            _save_alert_state(state)
            _dispatch_daily_summary(cfg, state, force=False)

    if cfg.get("missed_sunrise_enabled", False) and state.get("last_missed_sunrise_date") != today_key:
        if (9, 30) <= (now_ist.hour, now_ist.minute) < (12, 0):
            m = _get_today_summary_metrics(today_key)
            if m["active_samples"] == 0:
                results = _record_and_send_alert(
                    cfg,
                    state,
                    f"missed_sunrise_{today_key}",
                    "Solar Missed Sunrise Warning",
                    f"No solar AC generation (>20 W) recorded yet on {today_key} as of {now_ist.strftime('%H:%M IST')}. Check inverter/Wi-Fi.",
                    priority="high",
                    tags="warning",
                    respect_cooldown=False,
                )
                if any(r.get("ok") for r in results):
                    state["last_missed_sunrise_date"] = today_key
                    _save_alert_state(state)


def _effective_ac_w(doc: dict[str, Any]) -> float:
    """Zero frozen Modbus AC power when the inverter is in Fault or disconnected from the grid."""
    sc = int(doc.get("status_code", 0) or 0)
    grid_v = float(doc.get("grid_v", 0.0) or 0.0)
    if sc >= 4 or grid_v <= 1.0:
        return 0.0
    return float(doc.get("ac_w", 0.0) or 0.0)


def _serialize_doc(doc: dict[str, Any]) -> dict[str, Any]:
    """Convert a telemetry record into a JSON-safe dict with ISO UTC timestamp."""
    ts: datetime = doc["ts"]
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    fw1 = int(doc.get("fault_w1", 0) or 0)
    fw2 = int(doc.get("fault_w2", 0) or 0)
    return {
        "ts": ts.isoformat(),
        "serial": doc.get("serial", ""),
        "status_code": doc.get("status_code", 0),
        "status": doc.get("status", "Unknown"),
        "fault_w1": fw1,
        "fault_w2": fw2,
        "fault_labels": decode_fault_flags(fw1, fw2),
        "pv1_v": round(float(doc.get("pv1_v", 0.0)), 1),
        "pv1_a": round(float(doc.get("pv1_a", 0.0)), 1),
        "pv1_w": round(float(doc.get("pv1_w", 0.0)), 1),
        "pv2_v": round(float(doc.get("pv2_v", 0.0)), 1),
        "pv2_a": round(float(doc.get("pv2_a", 0.0)), 1),
        "pv2_w": round(float(doc.get("pv2_w", 0.0)), 1),
        "grid_v": round(float(doc.get("grid_v", 0.0)), 1),
        "grid_a": round(float(doc.get("grid_a", 0.0)), 1),
        "grid_hz": round(float(doc.get("grid_hz", 0.0)), 2),
        "ac_w": round(_effective_ac_w(doc), 1),
        "daily_kwh": round(float(doc.get("daily_kwh", 0.0)), 1),
        "total_kwh": round(float(doc.get("total_kwh", 0.0)), 1),
        "temp_c": round(float(doc.get("temp_c", 0.0)), 1),
    }


def _downsample(points: list[dict[str, Any]], max_points: int = 360) -> list[dict[str, Any]]:
    """Uniformly thin dense time-series points while preserving endpoints."""
    if len(points) <= max_points:
        return points
    step = len(points) / max_points
    sampled = [points[int(i * step)] for i in range(max_points - 1)]
    sampled.append(points[-1])
    return sampled


def _aggregate_daily(docs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Aggregate in-memory readings into IST calendar-day summaries."""
    buckets: dict[str, dict[str, Any]] = {}
    for doc in sorted(docs, key=lambda d: d["ts"]):
        ts: datetime = doc["ts"]
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        day_key = ts.astimezone(IST).strftime("%Y-%m-%d")
        bucket = buckets.setdefault(
            day_key,
            {
                "date": day_key,
                "daily_kwh": 0.0,
                "peak_ac_w": 0.0,
                "temp_sum": 0.0,
                "max_temp_c": -999.0,
                "first_ts": ts,
                "last_ts": ts,
                "overvolt_count": 0,
                "fault_count": 0,
                "n": 0,
            },
        )
        temp_c = float(doc.get("temp_c", 0.0))
        grid_v = float(doc.get("grid_v", 0.0))
        sc = int(doc.get("status_code", 0) or 0)
        # Use chronological last reading of the day so pre-reset sunrise values do not inflate daily_kwh.
        bucket["daily_kwh"] = float(doc.get("daily_kwh", 0.0))
        bucket["peak_ac_w"] = max(bucket["peak_ac_w"], _effective_ac_w(doc))
        bucket["temp_sum"] += temp_c
        bucket["max_temp_c"] = max(bucket["max_temp_c"], temp_c)
        if grid_v >= 250.0:
            bucket["overvolt_count"] += 1
        if sc >= 3:
            bucket["fault_count"] += 1
        if ts < bucket["first_ts"]:
            bucket["first_ts"] = ts
        if ts > bucket["last_ts"]:
            bucket["last_ts"] = ts
        bucket["n"] += 1

    result = []
    for day_key in sorted(buckets):
        b = buckets[day_key]
        result.append(
            {
                "date": day_key,
                "daily_kwh": round(b["daily_kwh"], 1),
                "peak_ac_w": round(b["peak_ac_w"], 1),
                "avg_temp_c": round(b["temp_sum"] / max(b["n"], 1), 1),
                "max_temp_c": round(b["max_temp_c"] if b["max_temp_c"] > -900 else 0.0, 1),
                "overvolt_count": b["overvolt_count"],
                "fault_count": b["fault_count"],
                "first_ts": b["first_ts"].isoformat(),
                "last_ts": b["last_ts"].isoformat(),
                "samples": b["n"],
            }
        )
    return result


def _aggregate_daily_mongo(cutoff: datetime) -> list[dict[str, Any]]:
    """Aggregate MongoDB telemetry documents by IST calendar day using ts DESC index."""
    pipeline = [
        {"$match": {"ts": {"$gte": cutoff}}},
        {"$sort": {"ts": -1}},
        {
            "$group": {
                "_id": {
                    "$dateToString": {"format": "%Y-%m-%d", "date": "$ts", "timezone": "Asia/Kolkata"}
                },
                "daily_kwh": {"$first": "$daily_kwh"},
                "peak_ac_w": {
                    "$max": {
                        "$cond": [
                            {"$or": [{"$gte": ["$status_code", 4]}, {"$lte": ["$grid_v", 1.0]}]},
                            0.0,
                            "$ac_w",
                        ]
                    }
                },
                "avg_temp_c": {"$avg": "$temp_c"},
                "max_temp_c": {"$max": "$temp_c"},
                "overvolt_count": {"$sum": {"$cond": [{"$gte": ["$grid_v", 250.0]}, 1, 0]}},
                "fault_count": {"$sum": {"$cond": [{"$gte": ["$status_code", 3]}, 1, 0]}},
                "first_ts": {"$last": "$ts"},
                "last_ts": {"$first": "$ts"},
                "samples": {"$sum": 1},
            }
        },
        {"$sort": {"_id": 1}},
    ]
    rows = []
    for r in telemetry_col.aggregate(pipeline):
        first_ts: datetime = r["first_ts"]
        last_ts: datetime = r["last_ts"]
        if first_ts.tzinfo is None:
            first_ts = first_ts.replace(tzinfo=timezone.utc)
        if last_ts.tzinfo is None:
            last_ts = last_ts.replace(tzinfo=timezone.utc)
        rows.append(
            {
                "date": r["_id"],
                "daily_kwh": round(float(r.get("daily_kwh", 0.0)), 1),
                "peak_ac_w": round(float(r.get("peak_ac_w", 0.0)), 1),
                "avg_temp_c": round(float(r.get("avg_temp_c", 0.0)), 1),
                "max_temp_c": round(float(r.get("max_temp_c", 0.0)), 1),
                "overvolt_count": int(r.get("overvolt_count", 0)),
                "fault_count": int(r.get("fault_count", 0)),
                "first_ts": first_ts.isoformat(),
                "last_ts": last_ts.isoformat(),
                "samples": int(r.get("samples", 0)),
            }
        )
    return rows


def _compute_series_stats(series: list[dict[str, Any]]) -> dict[str, Any]:
    """Summarize grid voltage, thermal range, efficiency, true peak, and active window for a series."""
    if not series:
        return {}
    grid_vs = [p["grid_v"] for p in series if p["grid_v"] > 0]
    temps = [p["temp_c"] for p in series if p["temp_c"] > 0]
    effs = []
    for p in series:
        pv_total = float(p.get("pv1_w", 0.0)) + float(p.get("pv2_w", 0.0))
        if pv_total > 100.0 and p["ac_w"] > 0:
            effs.append(min(100.0, (p["ac_w"] / pv_total) * 100.0))
    peak_pt = max(series, key=lambda p: float(p.get("ac_w", 0.0) or 0.0))
    active = [
        p for p in series
        if p.get("status_code") == 2 and (float(p.get("pv1_w", 0.0)) + float(p.get("pv2_w", 0.0))) >= 15.0 and p["ac_w"] > 10.0
    ]
    today_ist = datetime.now(IST).strftime("%Y-%m-%d")
    today_active = [
        p for p in active
        if datetime.fromisoformat(p["ts"]).astimezone(IST).strftime("%Y-%m-%d") == today_ist
    ]
    window_active = today_active or active
    high_grid_v_count = sum(1 for p in series if p.get("grid_v", 0.0) >= 250.0)
    alert_count = sum(1 for p in series if p.get("status_code", 0) >= 3 or p.get("fault_w1", 0) > 0)
    fault_labels: list[str] = []
    for p in series:
        for lbl in p.get("fault_labels", []):
            if lbl not in fault_labels:
                fault_labels.append(lbl)
    return {
        "peak_ac_w": round(float(peak_pt.get("ac_w", 0.0) or 0.0), 1),
        "peak_ts": peak_pt["ts"],
        "min_grid_v": round(min(grid_vs), 1) if grid_vs else 0.0,
        "max_grid_v": round(max(grid_vs), 1) if grid_vs else 0.0,
        "min_temp_c": round(min(temps), 1) if temps else 0.0,
        "max_temp_c": round(max(temps), 1) if temps else 0.0,
        "avg_eff_pct": round(sum(effs) / len(effs), 1) if effs else 0.0,
        "high_grid_v_count": high_grid_v_count,
        "alert_count": alert_count,
        "fault_labels": fault_labels,
        "active_start": window_active[0]["ts"] if window_active else None,
        "active_end": window_active[-1]["ts"] if window_active else None,
        "samples": len(series),
    }


@app.get("/")
def dashboard():
    """Serve the solar monitoring web dashboard."""
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/manifest.json")
def pwa_manifest():
    """Serve the Web App Manifest at root scope for PWA installation."""
    return FileResponse(STATIC_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/sw.js")
def pwa_service_worker():
    """Serve the Service Worker at root scope."""
    return FileResponse(
        STATIC_DIR / "sw.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/"},
    )


@app.get("/api/health")
def health(background_tasks: BackgroundTasks):
    """Report server and storage backend status and trigger throttled schedule checks."""
    global _last_schedule_check_mono
    now_mono = time.monotonic()
    if now_mono - _last_schedule_check_mono >= 60.0:
        _last_schedule_check_mono = now_mono
        background_tasks.add_task(_run_scheduled_checks)

    if telemetry_col is not None:
        count = telemetry_col.estimated_document_count()
        storage = "mongodb"
    else:
        count = len(memory_store)
        storage = "memory"
    return {"ok": True, "storage": storage, "count": count}


def _parse_reading_ts(raw_ts: int | float | str | None) -> datetime:
    """Parse an optional capture timestamp into UTC, falling back to current UTC time."""
    now = datetime.now(timezone.utc)
    if raw_ts is None or raw_ts == "":
        return now
    parsed: datetime | None = None
    try:
        if isinstance(raw_ts, (int, float)):
            sec = float(raw_ts)
            if sec > 1e12:
                sec /= 1000.0
            if sec >= 1_700_000_000:
                parsed = datetime.fromtimestamp(sec, tz=timezone.utc)
        elif isinstance(raw_ts, str):
            s = raw_ts.strip()
            if s.isdigit():
                return _parse_reading_ts(int(s))
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            parsed = dt.astimezone(timezone.utc)
    except (ValueError, OverflowError, OSError):
        parsed = None

    if parsed is None or parsed.year < 2024:
        return now
    if parsed > now + timedelta(minutes=5):
        return now
    return parsed


def _parse_ist_date_bound(date_str: str | None, end_of_day: bool = False) -> datetime | None:
    """Parse YYYY-MM-DD (IST) or ISO datetime into a UTC bound."""
    if not date_str or not date_str.strip():
        return None
    s = date_str.strip()
    try:
        if len(s) == 10 and s[4] == "-" and s[7] == "-":
            dt = datetime.strptime(s, "%Y-%m-%d").replace(tzinfo=IST)
            if end_of_day:
                dt = dt + timedelta(days=1) - timedelta(microseconds=1)
            return dt.astimezone(timezone.utc)
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=IST)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _build_telemetry_doc(payload: TelemetryIn) -> dict[str, Any]:
    """Convert a TelemetryIn payload into a storage document with capture timestamp."""
    doc = payload.model_dump(exclude={"ts"})
    doc["ts"] = _parse_reading_ts(payload.ts)
    return doc


@app.post("/api/ingest")
def ingest(
    payload: TelemetryIn,
    background_tasks: BackgroundTasks,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
):
    """Authenticate (if INGEST_API_KEY is set), store telemetry, and check threshold alerts."""
    if INGEST_API_KEY and x_api_key != INGEST_API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")

    doc = _build_telemetry_doc(payload)
    if telemetry_col is not None:
        telemetry_col.insert_one(doc)
    else:
        memory_store.append(doc)
    _month_cache["expires"] = 0.0
    background_tasks.add_task(_evaluate_ingest_alerts, dict(doc))

    return {
        "ok": True,
        "ts": doc["ts"].isoformat(),
        "storage": "mongodb" if telemetry_col is not None else "memory",
    }


@app.post("/api/ingest/batch")
def ingest_batch(
    payload: BatchTelemetryIn,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
):
    """Authenticate and store multiple queued telemetry readings in one request."""
    if INGEST_API_KEY and x_api_key != INGEST_API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")

    if not payload.items:
        return {"ok": True, "inserted": 0, "storage": "mongodb" if telemetry_col is not None else "memory"}

    docs = [_build_telemetry_doc(item) for item in payload.items]
    if telemetry_col is not None:
        telemetry_col.insert_many(docs, ordered=False)
    else:
        memory_store.extend(docs)
    _month_cache["expires"] = 0.0

    return {
        "ok": True,
        "inserted": len(docs),
        "storage": "mongodb" if telemetry_col is not None else "memory",
    }


def _get_month_summary() -> tuple[float, int]:
    """Compute current IST calendar month total solar generation (kWh) and active days."""
    now_mono = time.monotonic()
    if now_mono < _month_cache["expires"]:
        return _month_cache["month_kwh"], _month_cache["month_days"]

    now_ist = datetime.now(IST)
    month_start_ist = now_ist.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    month_start_utc = month_start_ist.astimezone(timezone.utc)

    if telemetry_col is not None:
        rows = _aggregate_daily_mongo(month_start_utc)
        month_kwh = round(sum(r["daily_kwh"] for r in rows), 1)
        month_days = len(rows)
    else:
        docs = [d for d in memory_store if d["ts"] >= month_start_utc]
        daily = _aggregate_daily(docs)
        month_kwh = round(sum(d["daily_kwh"] for d in daily), 1)
        month_days = len(daily)

    _month_cache.update({"expires": now_mono + 30.0, "month_kwh": month_kwh, "month_days": month_days})
    return month_kwh, month_days


@app.get("/api/latest")
def latest():
    """Return the most recent reading along with computed efficiency and online status."""
    doc = None
    if telemetry_col is not None:
        doc = telemetry_col.find_one(sort=[("ts", DESCENDING)])
    elif memory_store:
        doc = max(memory_store, key=lambda d: d["ts"])

    if not doc:
        return {"has_data": False, "online": False, "rated_ac_w": RATED_AC_WATTS}

    data = _serialize_doc(doc)
    ts = datetime.fromisoformat(data["ts"])
    age_s = max(0.0, (datetime.now(timezone.utc) - ts).total_seconds())
    pv_total_w = data["pv1_w"] + data["pv2_w"]
    efficiency = (
        round(min(100.0, (data["ac_w"] / pv_total_w) * 100.0), 1)
        if pv_total_w > 20.0
        else 0.0
    )
    month_kwh, month_days = _get_month_summary()
    return {
        "has_data": True,
        "online": age_s <= 90.0,
        "age_seconds": round(age_s, 1),
        "rated_ac_w": RATED_AC_WATTS,
        "efficiency_pct": efficiency,
        "load_pct": round(min(100.0, (data["ac_w"] / RATED_AC_WATTS) * 100.0), 1),
        "month_kwh": month_kwh,
        "month_days": month_days,
        "data": data,
    }


@app.get("/api/history")
def history(
    range_key: str = Query(default="24h", alias="range"),
    start: str | None = Query(default=None),
    end: str | None = Query(default=None),
    status: str = Query(default="all"),
    min_w: float = Query(default=0.0, ge=0.0),
    max_points: int = Query(default=420, ge=60, le=1200),
):
    """Return filtered time-series curve points, window diagnostics, and daily summaries."""
    now_utc = datetime.now(timezone.utc)
    hours_map = {
        "6h": 6,
        "12h": 12,
        "24h": 24,
        "7d": 24 * 7,
        "30d": 24 * 30,
        "90d": 24 * 90,
        "all": 24 * 365 * 5,
    }
    start_dt = _parse_ist_date_bound(start, end_of_day=False)
    end_dt = _parse_ist_date_bound(end, end_of_day=True)
    if start_dt is None:
        hours = hours_map.get(range_key, 24)
        start_dt = now_utc - timedelta(hours=hours)
    if end_dt is None:
        end_dt = now_utc

    daily_days = 90 if range_key in ("90d", "all") else 65
    daily_cutoff = min(start_dt, now_utc - timedelta(days=daily_days))

    if telemetry_col is not None:
        query: dict[str, Any] = {"ts": {"$gte": start_dt, "$lte": end_dt}}
        if min_w > 0:
            query["ac_w"] = {"$gte": min_w}
        if status == "normal":
            query["status_code"] = 2
        elif status == "standby":
            query["status_code"] = {"$in": [0, 1]}
        elif status == "alert":
            query["status_code"] = {"$gte": 3}

        docs = list(telemetry_col.find(query, {"_id": 0}).sort("ts", 1))
        daily = _aggregate_daily_mongo(daily_cutoff)
    else:
        raw_docs = sorted(memory_store, key=lambda d: d["ts"])
        docs = []
        for d in raw_docs:
            ts = d["ts"]
            if ts < start_dt or ts > end_dt:
                continue
            if min_w > 0 and float(d.get("ac_w", 0.0)) < min_w:
                continue
            sc = int(d.get("status_code", 0))
            if status == "normal" and sc != 2:
                continue
            if status == "standby" and sc not in (0, 1):
                continue
            if status == "alert" and sc < 3:
                continue
            docs.append(d)
        daily = _aggregate_daily([d for d in raw_docs if d["ts"] >= daily_cutoff])

    all_serialized = [_serialize_doc(d) for d in docs]
    series = _downsample(all_serialized, max_points=max_points)
    recent_tail = all_serialized[-100:]
    stats = _compute_series_stats(all_serialized)
    return {
        "range": range_key,
        "total_points": len(all_serialized),
        "series": series,
        "recent": recent_tail,
        "daily": daily,
        "stats": stats,
    }


def _fetch_day_curve(date_str: str) -> list[dict[str, Any]]:
    """Fetch a single IST day's downsampled AC curve keyed by minute-of-day (0..1439)."""
    start_dt = _parse_ist_date_bound(date_str, end_of_day=False)
    end_dt = _parse_ist_date_bound(date_str, end_of_day=True)
    if start_dt is None or end_dt is None:
        return []
    if telemetry_col is not None:
        docs = list(
            telemetry_col.find(
                {"ts": {"$gte": start_dt, "$lte": end_dt}},
                {"_id": 0, "ts": 1, "ac_w": 1, "pv1_w": 1, "pv2_w": 1, "status_code": 1, "grid_v": 1},
            ).sort("ts", 1)
        )
    else:
        docs = [d for d in sorted(memory_store, key=lambda x: x["ts"]) if start_dt <= d["ts"] <= end_dt]

    sampled = _downsample(docs, max_points=240)
    points: list[dict[str, Any]] = []
    for d in sampled:
        ts = d["ts"]
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        dt_ist = ts.astimezone(IST)
        mod = dt_ist.hour * 60 + dt_ist.minute
        points.append(
            {
                "mod": mod,
                "time": dt_ist.strftime("%H:%M"),
                "ac_w": round(_effective_ac_w(d), 1),
            }
        )
    return points


@app.get("/api/compare")
def compare_curves():
    """Return yesterday and best-day intraday curves aligned by IST minute-of-day."""
    now_ist = datetime.now(IST)
    today_key = now_ist.strftime("%Y-%m-%d")
    yest_key = (now_ist - timedelta(days=1)).strftime("%Y-%m-%d")
    cutoff = (now_ist - timedelta(days=90)).astimezone(timezone.utc)

    if telemetry_col is not None:
        daily = _aggregate_daily_mongo(cutoff)
    else:
        daily = _aggregate_daily([d for d in memory_store if d["ts"] >= cutoff])

    completed = [r for r in daily if r["date"] < today_key and r["daily_kwh"] > 0]
    best_row = max(completed, key=lambda r: r["daily_kwh"]) if completed else None
    yest_row = next((r for r in daily if r["date"] == yest_key), None)

    best_date = best_row["date"] if best_row else None
    return {
        "yesterday": {
            "date": yest_key,
            "daily_kwh": yest_row["daily_kwh"] if yest_row else 0.0,
            "points": _fetch_day_curve(yest_key),
        },
        "best": {
            "date": best_date,
            "daily_kwh": best_row["daily_kwh"] if best_row else 0.0,
            "points": _fetch_day_curve(best_date) if best_date else [],
        },
    }


@app.get("/api/weather")
async def get_weather():
    """Return cached local weather and hourly cloud cover for overlay on solar charts."""
    cfg = _load_settings()
    lat = float(cfg.get("latitude", 10.0159) or 10.0159)
    lon = float(cfg.get("longitude", 76.3419) or 76.3419)
    data = await asyncio.to_thread(fetch_open_meteo, lat, lon)
    data["location_name"] = cfg.get("location_name", "Kerala")
    return data


@app.get("/api/settings")
def get_settings():
    """Return persisted dashboard, alert, and ROI settings (with secrets masked)."""
    return mask_settings_for_client(_load_settings())


@app.post("/api/settings")
def update_settings(payload: SettingsIn):
    """Save alert, location, weather, and KSEB/ROI preferences."""
    saved = _save_settings(payload)
    return {"ok": True, "settings": mask_settings_for_client(saved)}


@app.get("/api/alerts/log")
def get_alert_log():
    """Return recent alert dispatches and daily summary tracking status."""
    state = _load_alert_state()
    return {
        "last_summary_date": state.get("last_summary_date", ""),
        "log": list(reversed(state.get("log", []))),
    }


def _summarize_channels(results: list[dict[str, Any]]) -> str:
    """Build a concise per-channel summary string for UI feedback."""
    parts = []
    for r in results:
        ch = r.get("channel", "channel")
        parts.append(f"{ch}: OK" if r.get("ok") else f"{ch}: {r.get('error', 'failed')}")
    return " · ".join(parts)


class TelegramDetectIn(BaseModel):
    """Optional bot token override when clicking Auto-Detect in the Settings UI."""

    bot_token: str | None = None


@app.post("/api/alerts/telegram-detect")
async def telegram_detect(payload: TelegramDetectIn | None = None):
    """Auto-detect Telegram chat ID from bot updates and save it into settings."""
    cfg = _load_settings()
    tok = (payload.bot_token if payload and payload.bot_token else cfg.get("telegram_bot_token", "")) or ""
    tok = tok.strip()
    if not tok:
        return {"ok": False, "detail": "Enter your Telegram Bot Token first."}
    res = await asyncio.to_thread(detect_telegram_chat_id, tok)
    if res.get("ok"):
        updates = SettingsIn(telegram_bot_token=tok, telegram_chat_id=res["chat_id"])
        _save_settings(updates)
    return res


@app.post("/api/alerts/test")
async def test_alert():
    """Immediately send a test notification to configured ntfy.sh and Telegram channels."""
    cfg = _load_settings()
    now_str = datetime.now(IST).strftime("%Y-%m-%d %H:%M:%S IST")
    results = await asyncio.to_thread(
        send_notifications,
        cfg,
        "Solar Observatory Test Alert",
        f"Alerts are working! Connected at {now_str}.",
        "default",
        "white_check_mark",
    )
    if not results:
        return {"ok": False, "detail": "No ntfy topic or Telegram Bot configured yet.", "channels": []}
    return {"ok": any(r.get("ok") for r in results), "detail": _summarize_channels(results), "channels": results}


@app.post("/api/alerts/summary-now")
async def trigger_summary_now():
    """Immediately dispatch today's KSEB solar summary notification."""
    cfg = _load_settings()
    state = _load_alert_state()
    has_channel = bool(cfg.get("ntfy_topic")) or bool(cfg.get("telegram_bot_token"))
    if not has_channel:
        return {"ok": False, "detail": "No ntfy topic or Telegram Bot configured yet.", "channels": []}
    results = await asyncio.to_thread(_dispatch_daily_summary, cfg, state, True)
    return {"ok": any(r.get("ok") for r in results), "detail": _summarize_channels(results), "channels": results}
