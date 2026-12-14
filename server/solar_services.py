"""Helper services for solar alerts, KSEB tariff math, fault decoding, and Open-Meteo weather."""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any

IST = timezone(timedelta(hours=5, minutes=30))

# Standard Deye / UTL string inverter fault bit descriptions (for registers 103..106).
_FAULT_W1_BITS: dict[int, str] = {
    0: "DC/DC Over-Current",
    1: "Grid Over-Voltage",
    2: "Grid Under-Voltage",
    3: "Grid Over-Frequency",
    4: "Grid Under-Frequency",
    5: "Grid Lost / Outage",
    6: "DC Injection High",
    7: "PV Over-Voltage",
    8: "PV Isolation Low",
    9: "GFCI / Leakage Current",
    10: "Inverter Over-Temp",
    11: "Relay Self-Check Fault",
    12: "Bus Over-Voltage",
    13: "Bus Under-Voltage",
    14: "AC Over-Current",
    15: "EEPROM / DSP Fault",
}

_WMO_WEATHER_LABELS: dict[int, str] = {
    0: "Clear Sky",
    1: "Mainly Clear",
    2: "Partly Cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Mist",
    51: "Light Drizzle",
    53: "Drizzle",
    55: "Dense Drizzle",
    61: "Light Rain",
    63: "Moderate Rain",
    65: "Heavy Rain",
    80: "Rain Showers",
    81: "Heavy Showers",
    82: "Violent Showers",
    95: "Thunderstorm",
    96: "Thunderstorm + Hail",
}

_weather_cache: dict[str, Any] = {"key": None, "expires": 0.0, "data": None}


def _symbol_to_label(sym: str) -> str:
    """Convert MET Norway symbol_code into a clean human-readable weather label."""
    s = (sym or "").split("_")[0].lower()
    mapping = {
        "clearsky": "Clear Sky",
        "fair": "Mostly Clear",
        "partlycloudy": "Partly Cloudy",
        "cloudy": "Overcast",
        "fog": "Fog",
        "lightrain": "Light Rain",
        "rain": "Rain",
        "heavyrain": "Heavy Rain",
        "lightrainshowers": "Light Showers",
        "rainshowers": "Rain Showers",
        "heavyrainshowers": "Heavy Showers",
        "thunderstorm": "Thunderstorm",
    }
    for prefix, label in mapping.items():
        if prefix in s:
            return label
    return "Clear" if not s else s.replace("snow", "Rain").title()


def _fetch_met_no(lat: float, lon: float) -> dict[str, Any] | None:
    """Fallback weather source via MET Norway Locationforecast when Open-Meteo rate-limits."""
    url = f"https://api.met.no/weatherapi/locationforecast/2.0/compact?lat={lat:.4f}&lon={lon:.4f}"
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "SolarObservatory/2.1 https://github.com/s-r-e-e-r-a-g/SolarMonitoring"},
        )
        with urllib.request.urlopen(req, timeout=7.0) as resp:
            raw = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError):
        return None

    ts_list = (raw.get("properties") or {}).get("timeseries") or []
    if not ts_list:
        return None

    hourly: list[dict[str, Any]] = []
    for entry in ts_list[:48]:
        t_str = entry.get("time", "")
        details = ((entry.get("data") or {}).get("instant") or {}).get("details") or {}
        try:
            dt_utc = datetime.fromisoformat(t_str.replace("Z", "+00:00"))
        except ValueError:
            continue
        dt_ist = dt_utc.astimezone(IST)
        hourly.append(
            {
                "ts": dt_utc.isoformat(),
                "time_ist": dt_ist.strftime("%Y-%m-%dT%H:%M"),
                "cloud_cover": round(float(details.get("cloud_area_fraction", 0.0))),
                "shortwave_w_m2": None,
                "temp_c": details.get("air_temperature", 0.0),
            }
        )

    first = ts_list[0]
    first_data = first.get("data") or {}
    first_details = (first_data.get("instant") or {}).get("details") or {}
    sym = ((first_data.get("next_1_hours") or {}).get("summary") or {}).get("symbol_code") or (
        ((first_data.get("next_6_hours") or {}).get("summary") or {}).get("symbol_code") or ""
    )
    return {
        "ok": True,
        "provider": "met.no",
        "current": {
            "cloud_cover": round(float(first_details.get("cloud_area_fraction", 0.0))),
            "temp_c": round(float(first_details.get("air_temperature", 0.0)), 1),
            "shortwave_w_m2": 0.0,
            "weather_code": 0,
            "weather_label": _symbol_to_label(sym),
        },
        "hourly": hourly,
    }


def default_settings() -> dict[str, Any]:
    """Build initial application settings seeded from environment variables."""
    return {
        "ntfy_topic": os.getenv("ALERT_NTFY_TOPIC", "").strip(),
        "telegram_bot_token": os.getenv("TELEGRAM_BOT_TOKEN", "").strip(),
        "telegram_chat_id": os.getenv("TELEGRAM_CHAT_ID", "").strip(),
        "alerts_enabled": True,
        "grid_outage_alert": True,
        "daily_summary_enabled": True,
        "summary_hour_ist": 18,
        "summary_minute_ist": 30,
        "missed_sunrise_enabled": False,
        "temp_warn_c": 70.0,
        "grid_high_v": 253.0,
        "grid_low_v": 195.0,
        "latitude": float(os.getenv("SITE_LAT", "10.0159")),
        "longitude": float(os.getenv("SITE_LON", "76.3419")),
        "location_name": os.getenv("SITE_NAME", "Kochi, Kerala"),
        "system_cost_inr": float(os.getenv("SYSTEM_COST_INR", "240000")),
        "kseb_cycle_start": os.getenv("KSEB_CYCLE_START", "").strip(),
        "kseb_usage_kwh": float(os.getenv("KSEB_USAGE_KWH", "220")),
        "kseb_surplus_rate": float(os.getenv("KSEB_SURPLUS_RATE", "2.79")),
    }


def mask_settings_for_client(cfg: dict[str, Any]) -> dict[str, Any]:
    """Return client-safe settings dict with Telegram bot token masked."""
    out = dict(cfg)
    tok = str(out.pop("telegram_bot_token", "") or "").strip()
    out["has_telegram_token"] = bool(tok)
    if tok and len(tok) > 8:
        out["telegram_token_preview"] = f"{tok[:4]}...{tok[-4:]}"
    elif tok:
        out["telegram_token_preview"] = "****"
    else:
        out["telegram_token_preview"] = ""
    return out


def decode_fault_flags(fault_w1: int, fault_w2: int) -> list[str]:
    """Decode non-zero Modbus fault bitmasks into human-readable labels."""
    labels: list[str] = []
    if fault_w1:
        for bit, name in _FAULT_W1_BITS.items():
            if fault_w1 & (1 << bit):
                labels.append(name)
        known_mask = sum(1 << b for b in _FAULT_W1_BITS)
        extra = fault_w1 & ~known_mask
        if extra:
            labels.append(f"Fault W1 0x{fault_w1:04X}")
    if fault_w2:
        labels.append(f"Fault W2 0x{fault_w2:04X}")
    return labels


def calc_kseb_energy_with_duty(monthly_units: float) -> float:
    """Calculate Kerala KSEB LT-1A monthly energy charge including 10% duty."""
    u = max(0.0, float(monthly_units))
    if u == 0.0:
        return 0.0
    energy = 0.0
    if u <= 250.0:
        slabs = ((50.0, 3.35), (50.0, 4.25), (50.0, 5.35), (50.0, 7.2), (50.0, 8.5))
        rem = u
        for cap, rate in slabs:
            if rem <= 0:
                break
            take = min(rem, cap)
            energy += take * rate
            rem -= take
    else:
        rate = 9.2
        if u <= 300.0:
            rate = 6.75
        elif u <= 350.0:
            rate = 7.6
        elif u <= 400.0:
            rate = 7.95
        elif u <= 500.0:
            rate = 8.25
        energy = u * rate
    return energy * 1.1


def calc_day_kseb_value(day_kwh: float, usage_kwh: float = 220.0, surplus_rate: float = 2.79) -> int:
    """Estimate INR value of a single day's solar generation under KSEB net metering."""
    kwh = max(0.0, float(day_kwh or 0.0))
    usage = max(1.0, float(usage_kwh or 220.0))
    daily_usage = usage / 30.0
    effective_bill_rate = calc_kseb_energy_with_duty(usage) / usage
    offset_kwh = min(kwh, daily_usage)
    surplus_kwh = max(0.0, kwh - daily_usage)
    return round(offset_kwh * effective_bill_rate + surplus_kwh * float(surplus_rate or 2.79))


def _normalize_telegram_token(raw_token: str) -> str:
    """Clean whitespace or accidental 'bot' URL prefix from a BotFather token."""
    tok = str(raw_token or "").strip()
    if tok.lower().startswith("bot") and ":" in tok and tok[3:tok.index(":")].isdigit():
        tok = tok[3:]
    return tok


def _format_http_error(exc: Exception) -> str:
    """Extract readable API error descriptions from urllib HTTPError responses."""
    if isinstance(exc, urllib.error.HTTPError):
        try:
            body = exc.read().decode("utf-8", errors="replace").strip()
            parsed = json.loads(body)
            desc = parsed.get("description") or parsed.get("error")
            if desc:
                return f"HTTP {exc.code}: {desc}"
        except Exception:
            pass
        return f"HTTP {exc.code}: {exc.reason}"
    return str(exc)


def detect_telegram_chat_id(bot_token: str) -> dict[str, Any]:
    """Verify bot token via getMe and extract the latest chat.id from getUpdates."""
    tok = _normalize_telegram_token(bot_token)
    if not tok or ":" not in tok:
        return {"ok": False, "detail": "Invalid Bot Token format (expected 123456789:ABC...)."}

    base = f"https://api.telegram.org/bot{urllib.parse.quote(tok, safe=':-_')}"
    bot_username = ""
    try:
        with urllib.request.urlopen(f"{base}/getMe", timeout=8.0) as resp:
            me = json.loads(resp.read().decode("utf-8"))
        if not me.get("ok"):
            return {"ok": False, "detail": me.get("description", "Bot authentication failed.")}
        bot_username = me.get("result", {}).get("username", "")
    except Exception as exc:
        return {"ok": False, "detail": f"Bot token check failed — {_format_http_error(exc)}"}

    try:
        with urllib.request.urlopen(f"{base}/getUpdates?limit=25", timeout=8.0) as resp:
            updates = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        return {"ok": False, "detail": f"Could not fetch updates — {_format_http_error(exc)}"}

    for upd in reversed(updates.get("result") or []):
        chat = (
            (upd.get("message") or {}).get("chat")
            or (upd.get("edited_message") or {}).get("chat")
            or (upd.get("channel_post") or {}).get("chat")
            or (upd.get("my_chat_member") or {}).get("chat")
        )
        if chat and chat.get("id") is not None:
            handle = chat.get("username")
            label = f"@{handle}" if handle else (chat.get("title") or chat.get("first_name") or "User")
            return {
                "ok": True,
                "chat_id": str(chat["id"]),
                "label": label,
                "bot_username": bot_username,
            }

    bot_tag = f"@{bot_username}" if bot_username else "your bot"
    return {
        "ok": False,
        "bot_username": bot_username,
        "detail": f"Connected to {bot_tag}, but no messages yet. Open {bot_tag} in Telegram, tap Start / send 'hi', then click Auto-Detect again.",
    }


def send_notifications(
    cfg: dict[str, Any],
    title: str,
    message: str,
    priority: str = "default",
    tags: str = "sunny",
) -> list[dict[str, Any]]:
    """Send notifications synchronously to configured ntfy.sh and Telegram channels."""
    results: list[dict[str, Any]] = []
    topic = str(cfg.get("ntfy_topic", "") or "").strip().strip("/")
    if topic:
        # Strip any accidental https://ntfy.sh/ prefix if user pasted a full URL.
        if "ntfy.sh/" in topic:
            topic = topic.split("ntfy.sh/", 1)[1].strip("/")
        url = f"https://ntfy.sh/{urllib.parse.quote(topic, safe='_-')}"
        ascii_title = title.encode("ascii", errors="ignore").decode("ascii").strip() or "Solar Alert"
        req = urllib.request.Request(
            url,
            data=message.encode("utf-8"),
            headers={
                "Title": ascii_title,
                "Priority": priority,
                "Tags": tags,
                "Content-Type": "text/plain; charset=utf-8",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=8.0) as resp:
                results.append({"channel": "ntfy", "ok": 200 <= resp.status < 300, "status": resp.status})
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            results.append({"channel": "ntfy", "ok": False, "error": _format_http_error(exc)})

    bot_token = _normalize_telegram_token(cfg.get("telegram_bot_token", ""))
    chat_id = str(cfg.get("telegram_chat_id", "") or "").strip()
    if bot_token and chat_id:
        tg_url = f"https://api.telegram.org/bot{urllib.parse.quote(bot_token, safe=':-_')}/sendMessage"
        payload = json.dumps({"chat_id": chat_id, "text": f"{title}\n\n{message}"}).encode("utf-8")
        req = urllib.request.Request(
            tg_url,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=8.0) as resp:
                results.append({"channel": "telegram", "ok": 200 <= resp.status < 300, "status": resp.status})
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            results.append({"channel": "telegram", "ok": False, "error": _format_http_error(exc)})
    elif bot_token and not chat_id:
        results.append(
            {
                "channel": "telegram",
                "ok": False,
                "error": "Telegram Chat ID is blank — message your bot on Telegram and click Auto-Detect",
            }
        )

    return results


def fetch_open_meteo(lat: float, lon: float) -> dict[str, Any]:
    """Fetch cached hourly cloud cover & irradiance for the solar site via Open-Meteo."""
    key = f"{round(lat, 3)},{round(lon, 3)}"
    now_mono = time.monotonic()
    if _weather_cache["key"] == key and now_mono < _weather_cache["expires"] and _weather_cache["data"]:
        return _weather_cache["data"]

    url = (
        "https://api.open-meteo.com/v1/forecast?"
        f"latitude={lat:.4f}&longitude={lon:.4f}"
        "&hourly=cloud_cover,shortwave_radiation,temperature_2m"
        "&current=cloud_cover,temperature_2m,weather_code,shortwave_radiation"
        "&timezone=Asia%2FKolkata&past_days=2&forecast_days=1"
    )
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "SolarObservatory/2.1"})
        with urllib.request.urlopen(req, timeout=6.0) as resp:
            raw = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
        fallback = _fetch_met_no(lat, lon)
        if fallback:
            _weather_cache.update({"key": key, "expires": now_mono + 900.0, "data": fallback})
            return fallback
        if _weather_cache["key"] == key and _weather_cache["data"]:
            return _weather_cache["data"]
        return {"ok": False, "error": str(exc), "current": None, "hourly": []}

    cur = raw.get("current") or {}
    wcode = int(cur.get("weather_code", 0) or 0)
    current_info = {
        "cloud_cover": cur.get("cloud_cover", 0),
        "temp_c": cur.get("temperature_2m", 0.0),
        "shortwave_w_m2": cur.get("shortwave_radiation", 0.0),
        "weather_code": wcode,
        "weather_label": _WMO_WEATHER_LABELS.get(wcode, "Cloudy" if wcode > 2 else "Clear"),
    }

    hourly_raw = raw.get("hourly") or {}
    times = hourly_raw.get("time") or []
    clouds = hourly_raw.get("cloud_cover") or []
    rads = hourly_raw.get("shortwave_radiation") or []
    temps = hourly_raw.get("temperature_2m") or []

    hourly: list[dict[str, Any]] = []
    for idx, t_str in enumerate(times):
        try:
            dt_ist = datetime.fromisoformat(t_str).replace(tzinfo=IST)
        except ValueError:
            continue
        hourly.append(
            {
                "ts": dt_ist.astimezone(timezone.utc).isoformat(),
                "time_ist": t_str,
                "cloud_cover": clouds[idx] if idx < len(clouds) else None,
                "shortwave_w_m2": rads[idx] if idx < len(rads) else None,
                "temp_c": temps[idx] if idx < len(temps) else None,
            }
        )

    out = {"ok": True, "current": current_info, "hourly": hourly}
    _weather_cache.update({"key": key, "expires": now_mono + 900.0, "data": out})
    return out
