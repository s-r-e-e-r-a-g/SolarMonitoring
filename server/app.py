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

    ts: int | float | str | None = None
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


class BatchTelemetryIn(BaseModel):
    """Batch of queued telemetry readings flushed after an outage."""

    items: list[TelemetryIn] = Field(default_factory=list, max_length=200)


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
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
):
    """Authenticate (if INGEST_API_KEY is set) and store a telemetry reading."""
    if INGEST_API_KEY and x_api_key != INGEST_API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")

    doc = _build_telemetry_doc(payload)
    if telemetry_col is not None:
        telemetry_col.insert_one(doc)
    else:
        memory_store.append(doc)
    _month_cache["expires"] = 0.0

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

    daily_days = 90 if range_key in ("90d", "all") else 30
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
