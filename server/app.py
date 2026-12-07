"""Render + MongoDB backend and web dashboard for UTL GT-4-GXS1 solar telemetry."""

from __future__ import annotations

import os
import time
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from pymongo import DESCENDING, MongoClient

load_dotenv()

IST = timezone(timedelta(hours=5, minutes=30))
STATIC_DIR = Path(__file__).parent / "static"
RATED_AC_WATTS = 4000.0

MONGODB_URI = os.getenv("MONGODB_URI", "").strip()
MONGODB_DB = os.getenv("MONGODB_DB", "solar_monitoring").strip() or "solar_monitoring"
INGEST_API_KEY = os.getenv("INGEST_API_KEY", "").strip()

mongo_client: MongoClient | None = None
telemetry_col = None
memory_store: deque[dict[str, Any]] = deque(maxlen=5000)
_month_cache: dict[str, Any] = {"expires": 0.0, "month_kwh": 0.0, "month_days": 0}


class TelemetryIn(BaseModel):
    """Telemetry payload posted by ESP32-C3 or solar_read.py."""

    serial: str = Field(default="2606089015", max_length=32)
    status_code: int = 0
    status: str = Field(default="Unknown", max_length=24)
    pv1_v: float = 0.0
    pv1_a: float = 0.0
    pv1_w: float = 0.0
    grid_v: float = 0.0
    grid_a: float = 0.0
    grid_hz: float = 0.0
    ac_w: float = 0.0
    daily_kwh: float = 0.0
    total_kwh: float = 0.0
    temp_c: float = 0.0


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize MongoDB connection and indexes when MONGODB_URI is set."""
    global mongo_client, telemetry_col
    if MONGODB_URI:
        mongo_client = MongoClient(MONGODB_URI, serverSelectionTimeoutMS=5000)
        db = mongo_client[MONGODB_DB]
        telemetry_col = db["telemetry"]
        telemetry_col.create_index([("ts", DESCENDING)])
    yield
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


def _serialize_doc(doc: dict[str, Any]) -> dict[str, Any]:
    """Convert a telemetry record into a JSON-safe dict with ISO UTC timestamp."""
    ts: datetime = doc["ts"]
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return {
        "ts": ts.isoformat(),
        "serial": doc.get("serial", ""),
        "status_code": doc.get("status_code", 0),
        "status": doc.get("status", "Unknown"),
        "pv1_v": round(float(doc.get("pv1_v", 0.0)), 1),
        "pv1_a": round(float(doc.get("pv1_a", 0.0)), 1),
        "pv1_w": round(float(doc.get("pv1_w", 0.0)), 1),
        "grid_v": round(float(doc.get("grid_v", 0.0)), 1),
        "grid_a": round(float(doc.get("grid_a", 0.0)), 1),
        "grid_hz": round(float(doc.get("grid_hz", 0.0)), 2),
        "ac_w": round(float(doc.get("ac_w", 0.0)), 1),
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
                "n": 0,
            },
        )
        temp_c = float(doc.get("temp_c", 0.0))
        # Use chronological last reading of the day so pre-reset sunrise values do not inflate daily_kwh.
        bucket["daily_kwh"] = float(doc.get("daily_kwh", 0.0))
        bucket["peak_ac_w"] = max(bucket["peak_ac_w"], float(doc.get("ac_w", 0.0)))
        bucket["temp_sum"] += temp_c
        bucket["max_temp_c"] = max(bucket["max_temp_c"], temp_c)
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
                "peak_ac_w": {"$max": "$ac_w"},
                "avg_temp_c": {"$avg": "$temp_c"},
                "max_temp_c": {"$max": "$temp_c"},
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
                "first_ts": first_ts.isoformat(),
                "last_ts": last_ts.isoformat(),
                "samples": int(r.get("samples", 0)),
            }
        )
    return rows


def _compute_series_stats(series: list[dict[str, Any]]) -> dict[str, Any]:
    """Summarize grid voltage, thermal range, efficiency, and active window for a series."""
    if not series:
        return {}
    grid_vs = [p["grid_v"] for p in series if p["grid_v"] > 0]
    temps = [p["temp_c"] for p in series if p["temp_c"] > 0]
    effs = [
        min(100.0, (p["ac_w"] / p["pv1_w"]) * 100.0)
        for p in series
        if p["pv1_w"] > 50.0 and p["ac_w"] > 0
    ]
    active = [p for p in series if p["ac_w"] > 10.0]
    today_ist = datetime.now(IST).strftime("%Y-%m-%d")
    today_active = [
        p for p in active
        if datetime.fromisoformat(p["ts"]).astimezone(IST).strftime("%Y-%m-%d") == today_ist
    ]
    window_active = today_active or active
    return {
        "min_grid_v": round(min(grid_vs), 1) if grid_vs else 0.0,
        "max_grid_v": round(max(grid_vs), 1) if grid_vs else 0.0,
        "min_temp_c": round(min(temps), 1) if temps else 0.0,
        "max_temp_c": round(max(temps), 1) if temps else 0.0,
        "avg_eff_pct": round(sum(effs) / len(effs), 1) if effs else 0.0,
        "active_start": window_active[0]["ts"] if window_active else None,
        "active_end": window_active[-1]["ts"] if window_active else None,
        "samples": len(series),
    }


@app.get("/")
def dashboard():
    """Serve the solar monitoring web dashboard."""
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
def health():
    """Report server and storage backend status."""
    if telemetry_col is not None:
        count = telemetry_col.estimated_document_count()
        storage = "mongodb"
    else:
        count = len(memory_store)
        storage = "memory"
    return {"ok": True, "storage": storage, "count": count}


@app.post("/api/ingest")
def ingest(
    payload: TelemetryIn,
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
):
    """Authenticate (if INGEST_API_KEY is set) and store a telemetry reading."""
    if INGEST_API_KEY and x_api_key != INGEST_API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")

    now = datetime.now(timezone.utc)
    doc = payload.model_dump()
    doc["ts"] = now

    if telemetry_col is not None:
        telemetry_col.insert_one(doc)
    else:
        memory_store.append(doc)

    return {"ok": True, "ts": now.isoformat(), "storage": "mongodb" if telemetry_col is not None else "memory"}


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
        doc = memory_store[-1]

    if not doc:
        return {"has_data": False, "online": False, "rated_ac_w": RATED_AC_WATTS}

    data = _serialize_doc(doc)
    ts = datetime.fromisoformat(data["ts"])
    age_s = max(0.0, (datetime.now(timezone.utc) - ts).total_seconds())
    efficiency = (
        round(min(100.0, (data["ac_w"] / data["pv1_w"]) * 100.0), 1)
        if data["pv1_w"] > 20.0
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
def history(range_key: str = Query(default="24h", alias="range")):
    """Return time-series curve points, window diagnostics, and 30-day daily summaries."""
    hours_map = {"24h": 24, "7d": 24 * 7, "30d": 24 * 30}
    hours = hours_map.get(range_key, 24)
    cutoff = datetime.now(timezone.utc) - timedelta(hours=hours)
    daily_cutoff = datetime.now(timezone.utc) - timedelta(days=30)

    if telemetry_col is not None:
        docs = list(
            telemetry_col.find({"ts": {"$gte": cutoff}}, {"_id": 0}).sort("ts", 1)
        )
        daily = _aggregate_daily_mongo(daily_cutoff)
    else:
        docs = [d for d in memory_store if d["ts"] >= cutoff]
        daily = _aggregate_daily([d for d in memory_store if d["ts"] >= daily_cutoff])

    series = _downsample([_serialize_doc(d) for d in docs], max_points=360)
    stats = _compute_series_stats(series)
    return {"range": range_key, "series": series, "daily": daily, "stats": stats}
