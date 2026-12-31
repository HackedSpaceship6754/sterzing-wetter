"""ML-Pipeline & Forecast-Export für das Sterzing & Rosskopf Wetter-System.

Aufgaben:
1. Prüft, wie viele echte Vorhersage-vs.-Messwert-Paare für Sterzing (37100MS)
   in `data/weather_archive.sqlite` vorliegen.
   - Kaltstart (< 120 Paare): sofortiger **BETA-Start** auf 30 Tagen
     Open-Meteo-Multi-Modell-Historie (Proxy-Ziel: hochaufgelöster Alpen-Konsens).
   - Live (>= 120 Paare): Training direkt auf echten Messwerten von `37100MS`.
2. Trainiert LightGBM für Temperatur, Wind und Niederschlag (0–48 h) mit
   chronologischem 80/20-Split (kein Future-Leakage).
3. Vergleicht jedes ML-Modell laufend gegen die Rohmodell-Baseline (MAE / RMSE)
   und aktiviert bei Drift oder Ausreißern automatisch das **Fallback auf Rohmodelle**.
4. **Rosskopf Bergstation (1.860 m):** strikt OHNE ML (`ml_enabled: false`) –
   exportiert ausschließlich einen unkorrigierten Multi-Modell- und Höhenvergleich
   inkl. Pflicht-Hinweistext.
5. Exportiert `docs/data/forecast.json` für die statische WebApp.
"""

from __future__ import annotations

import json
import math
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# Erlaubt sowohl `python scripts/ml_pipeline.py`
# als auch `python -m scripts.ml_pipeline`.
SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from scripts.db import (
    connect_db,
    get_db_path,
    init_db,
    load_config,
    log_ingest_run,
    utc_now_iso,
)

JOB_NAME = "ml_pipeline"
LIVE_PAIRS_REQUIRED = 120
BETA_HISTORY_DAYS = 30
TARGET_VARS = ("temp_c", "wind_speed_kmh", "precip_mm")
HIGH_RES_CONSENSUS_MODELS = (
    "meteoswiss_icon_ch1",
    "icon_d2",
    "meteofrance_arome_france_hd",
)
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
USER_AGENT = "sterzing-wetter/0.4"

# Zuordnung zwischen internen Variablennamen und Open-Meteo-Feldnamen
VAR_TO_OM = {
    "temp_c": "temperature_2m",
    "wind_speed_kmh": "wind_speed_10m",
    "precip_mm": "precipitation",
    "rel_humidity_pct": "relative_humidity_2m",
    "cloud_cover_pct": "cloud_cover",
}


# ---------------------------------------------------------------------------
# Zeit- und Statistik-Helfer (ohne externe Abhängigkeiten)
# ---------------------------------------------------------------------------

def _parse_utc(ts: str) -> datetime:
    cleaned = ts.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1]
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _format_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _last_sunday(year: int, month: int) -> int:
    next_month = datetime(year + 1, 1, 1) if month == 12 else datetime(year, month + 1, 1)
    last_day = next_month - timedelta(days=1)
    offset = (last_day.weekday() + 1) % 7
    return last_day.day - offset


def _utc_to_rome(dt_utc: datetime) -> datetime:
    try:
        return dt_utc.astimezone(ZoneInfo("Europe/Rome"))
    except ZoneInfoNotFoundError:
        y = dt_utc.year
        dst_start = datetime(y, 3, _last_sunday(y, 3), 1, 0, tzinfo=timezone.utc)
        dst_end = datetime(y, 10, _last_sunday(y, 10), 1, 0, tzinfo=timezone.utc)
        offset_h = 2 if dst_start <= dt_utc < dst_end else 1
        return dt_utc + timedelta(hours=offset_h)


def _median(values: list[float]) -> float | None:
    if not values:
        return None
    s = sorted(values)
    n = len(s)
    mid = n // 2
    if n % 2 == 1:
        return s[mid]
    return (s[mid - 1] + s[mid]) / 2.0


def _mean(values: list[float]) -> float | None:
    if not values:
        return None
    return sum(values) / len(values)


def _std(values: list[float]) -> float:
    if len(values) < 2:
        return 0.0
    m = sum(values) / len(values)
    var = sum((x - m) ** 2 for x in values) / len(values)
    return math.sqrt(var)


def _round_or_none(value: float | None, digits: int = 1) -> float | None:
    if value is None or math.isnan(value) or math.isinf(value):
        return None
    return round(float(value), digits)


def _estimate_snowline_m(
    freezing_level_m: float | None,
    sterzing_temp_c: float | None,
    sterzing_elev_m: float = 939.0,
) -> int | None:
    """Schätzt die Schneefallgrenze aus Nullgradgrenze oder Tal-Temperatur."""
    if freezing_level_m is not None:
        return max(0, int(round(freezing_level_m - 250.0)))
    if sterzing_temp_c is not None:
        return max(0, int(round(sterzing_elev_m + max(0.0, (sterzing_temp_c - 1.0) / 0.0065))))
    return None


def _ensure_metrics_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ml_metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            evaluated_at_utc TEXT NOT NULL,
            ml_mode TEXT NOT NULL,
            evaluation_source TEXT NOT NULL,
            live_pairs_count INTEGER NOT NULL,
            target_var TEXT NOT NULL,
            ml_mae REAL,
            baseline_mae REAL,
            ml_rmse REAL,
            baseline_rmse REAL,
            fallback_active INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    conn.commit()


# ---------------------------------------------------------------------------
# Laden von Live-Daten & Vorhersageläufen aus SQLite
# ---------------------------------------------------------------------------

def load_latest_forecasts(
    conn: sqlite3.Connection,
    location_id: str,
) -> tuple[str | None, dict[str, dict[str, Any]]]:
    """Lädt den neuesten Modell-Lauf für einen Standort, gruppiert nach valid_time_utc."""
    row = conn.execute(
        """
        SELECT run_time_utc
        FROM model_forecasts
        WHERE location_id = ?
        ORDER BY run_time_utc DESC
        LIMIT 1
        """,
        (location_id,),
    ).fetchone()
    if row is None:
        return None, {}

    run_time_utc = str(row["run_time_utc"])
    fc_rows = conn.execute(
        """
        SELECT model_name, valid_time_utc, lead_hours,
               temp_c, precip_mm, wind_speed_kmh, wind_gust_kmh,
               rel_humidity_pct, cloud_cover_pct, freezing_level_m, snowfall_cm
        FROM model_forecasts
        WHERE location_id = ? AND run_time_utc = ?
        ORDER BY valid_time_utc ASC, model_name ASC
        """,
        (location_id, run_time_utc),
    ).fetchall()

    grouped: dict[str, dict[str, Any]] = {}
    for r in fc_rows:
        vt = str(r["valid_time_utc"])
        entry = grouped.setdefault(
            vt,
            {"valid_time_utc": vt, "lead_hours": int(r["lead_hours"]), "models": {}},
        )
        entry["lead_hours"] = min(entry["lead_hours"], int(r["lead_hours"]))
        entry["models"][str(r["model_name"])] = {
            "temp_c": r["temp_c"],
            "precip_mm": r["precip_mm"],
            "wind_speed_kmh": r["wind_speed_kmh"],
            "wind_gust_kmh": r["wind_gust_kmh"],
            "rel_humidity_pct": r["rel_humidity_pct"],
            "cloud_cover_pct": r["cloud_cover_pct"],
            "freezing_level_m": r["freezing_level_m"],
            "snowfall_cm": r["snowfall_cm"],
        }

    return run_time_utc, grouped


def load_live_sterzing_pairs(
    conn: sqlite3.Connection,
) -> list[dict[str, Any]]:
    """Paart echte Messwerte von `37100MS` mit gespeicherten Vorhersagen (lead 1–48 h)."""
    rows = conn.execute(
        """
        SELECT
            fc.valid_time_utc,
            fc.run_time_utc,
            fc.model_name,
            fc.temp_c,
            fc.precip_mm,
            fc.wind_speed_kmh,
            fc.rel_humidity_pct,
            fc.cloud_cover_pct,
            obs.temp_c AS obs_temp_c,
            obs.precip_mm AS obs_precip_mm,
            obs.wind_speed_kmh AS obs_wind_speed_kmh,
            ABS(strftime('%s', obs.observed_at_utc) - strftime('%s', fc.valid_time_utc)) AS diff_s
        FROM model_forecasts fc
        JOIN observations obs
          ON obs.station_code = '37100MS'
         AND ABS(strftime('%s', obs.observed_at_utc) - strftime('%s', fc.valid_time_utc)) <= 900
        WHERE fc.location_id = 'sterzing'
          AND fc.lead_hours BETWEEN 1 AND 48
        ORDER BY fc.valid_time_utc ASC, diff_s ASC
        """
    ).fetchall()

    # Gruppiere pro (valid_time_utc, run_time_utc) -> je 1 Trainingszeile
    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for r in rows:
        key = (str(r["valid_time_utc"]), str(r["run_time_utc"]))
        rec = by_key.setdefault(
            key,
            {
                "valid_time_utc": key[0],
                "models": {},
                "targets": {
                    "temp_c": r["obs_temp_c"],
                    "wind_speed_kmh": r["obs_wind_speed_kmh"],
                    "precip_mm": r["obs_precip_mm"],
                },
            },
        )
        m_name = str(r["model_name"])
        # Erster Treffer hat kleinstes diff_s durch ORDER BY
        if m_name not in rec["models"]:
            rec["models"][m_name] = {
                "temp_c": r["temp_c"],
                "wind_speed_kmh": r["wind_speed_kmh"],
                "precip_mm": r["precip_mm"],
                "rel_humidity_pct": r["rel_humidity_pct"],
                "cloud_cover_pct": r["cloud_cover_pct"],
            }

    return sorted(by_key.values(), key=lambda x: x["valid_time_utc"])


def load_latest_sterzing_observation(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT station_code, observed_at_utc, observed_at_local,
               temp_c, rel_humidity_pct, pressure_hpa, precip_mm,
               wind_speed_kmh, wind_gust_kmh, wind_dir, global_rad_wm2
        FROM observations
        WHERE station_code = '37100MS'
        ORDER BY observed_at_utc DESC
        LIMIT 1
        """
    ).fetchone()
    if row is None:
        return None
    return dict(row)


# ---------------------------------------------------------------------------
# Beta-Historie über Open-Meteo (past_days=30 auf api.open-meteo.com)
# ---------------------------------------------------------------------------

def fetch_beta_history(
    sterzing_cfg: dict[str, Any],
    model_ids: list[str],
    past_days: int = BETA_HISTORY_DAYS,
) -> list[dict[str, Any]]:
    """Lädt 30 Tage Multi-Modell-Historie für den sofortigen BETA-Kaltstart."""
    hourly_vars = ",".join(VAR_TO_OM.values())
    params = {
        "latitude": sterzing_cfg["lat"],
        "longitude": sterzing_cfg["lon"],
        "elevation": sterzing_cfg["elevation_m"],
        "hourly": hourly_vars,
        "models": ",".join(model_ids),
        "past_days": past_days,
        "forecast_days": 1,
        "timezone": "UTC",
    }
    url = f"{OPEN_METEO_URL}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=25) as response:
        payload = json.loads(response.read().decode("utf-8"))

    hourly = payload.get("hourly")
    if not isinstance(hourly, dict) or not hourly.get("time"):
        raise ValueError("Open-Meteo-Historie enthält keine 'hourly'-Zeitreihe.")

    times: list[str] = hourly["time"]
    now_utc = datetime.now(timezone.utc)
    records: list[dict[str, Any]] = []

    for idx, raw_time in enumerate(times):
        valid_dt = _parse_utc(raw_time)
        # Nur abgeschlossene Stunden für das Training verwenden
        if valid_dt >= now_utc:
            continue

        models_data: dict[str, dict[str, float | None]] = {}
        for m_id in model_ids:
            m_dict: dict[str, float | None] = {}
            for internal_var, om_var in VAR_TO_OM.items():
                key = f"{om_var}_{m_id}" if len(model_ids) > 1 else om_var
                arr = hourly.get(key) or []
                val = arr[idx] if idx < len(arr) else None
                m_dict[internal_var] = float(val) if val is not None else None
            models_data[m_id] = m_dict

        # Proxy-Zielwert für den Beta-Start: hochaufgelöster Alpen-Konsens
        # (Mittelwert aus ICON-CH1, ICON-D2, AROME HD – Fallback auf Median aller Modelle)
        targets: dict[str, float | None] = {}
        for var in TARGET_VARS:
            hi_vals = [
                models_data[m][var]
                for m in HIGH_RES_CONSENSUS_MODELS
                if m in models_data and models_data[m].get(var) is not None
            ]
            if hi_vals:
                targets[var] = _mean(hi_vals)
            else:
                all_vals = [
                    models_data[m][var]
                    for m in model_ids
                    if models_data[m].get(var) is not None
                ]
                targets[var] = _median(all_vals)

        records.append(
            {
                "valid_time_utc": _format_utc(valid_dt),
                "models": models_data,
                "targets": targets,
            }
        )

    return records


# ---------------------------------------------------------------------------
# Feature-Engineering (identisch für Training & Inferenz)
# ---------------------------------------------------------------------------

def get_feature_columns(model_ids: list[str]) -> list[str]:
    cols: list[str] = []
    for var in TARGET_VARS:
        for m_id in model_ids:
            cols.append(f"{var}__{m_id}")
        cols.extend(
            [
                f"{var}__median",
                f"{var}__mean",
                f"{var}__std",
                f"{var}__min",
                f"{var}__max",
                f"{var}__spread",
            ]
        )
    cols.extend(
        [
            "rel_humidity_pct__median",
            "cloud_cover_pct__median",
            "hour_sin",
            "hour_cos",
            "doy_sin",
            "doy_cos",
        ]
    )
    return cols


def build_feature_row(
    valid_time_utc: str,
    models_data: dict[str, dict[str, Any]],
    model_ids: list[str],
) -> tuple[dict[str, float], dict[str, dict[str, float | None]]]:
    """Erstellt einen Feature-Vektor + Rohmodell-Statistiken für eine Stunde."""
    features: dict[str, float] = {}
    raw_stats: dict[str, dict[str, float | None]] = {}

    for var in TARGET_VARS:
        available = [
            float(models_data[m][var])
            for m in model_ids
            if m in models_data and models_data[m].get(var) is not None
        ]
        med = _median(available)
        mean_v = _mean(available)
        std_v = _std(available)
        min_v = min(available) if available else None
        max_v = max(available) if available else None
        spread_v = (max_v - min_v) if (min_v is not None and max_v is not None) else 0.0

        fill_val = med if med is not None else 0.0
        for m_id in model_ids:
            v = models_data.get(m_id, {}).get(var)
            features[f"{var}__{m_id}"] = float(v) if v is not None else fill_val

        features[f"{var}__median"] = fill_val
        features[f"{var}__mean"] = mean_v if mean_v is not None else fill_val
        features[f"{var}__std"] = std_v
        features[f"{var}__min"] = min_v if min_v is not None else fill_val
        features[f"{var}__max"] = max_v if max_v is not None else fill_val
        features[f"{var}__spread"] = spread_v

        raw_stats[var] = {
            "median": med,
            "mean": mean_v,
            "min": min_v,
            "max": max_v,
            "spread": spread_v,
        }

    for ctx_var, default_val in (("rel_humidity_pct", 70.0), ("cloud_cover_pct", 50.0)):
        vals = [
            float(models_data[m][ctx_var])
            for m in model_ids
            if m in models_data and models_data[m].get(ctx_var) is not None
        ]
        med = _median(vals)
        features[f"{ctx_var}__median"] = med if med is not None else default_val

    local_dt = _utc_to_rome(_parse_utc(valid_time_utc))
    hour = local_dt.hour
    doy = local_dt.timetuple().tm_yday
    features["hour_sin"] = math.sin(2.0 * math.pi * hour / 24.0)
    features["hour_cos"] = math.cos(2.0 * math.pi * hour / 24.0)
    features["doy_sin"] = math.sin(2.0 * math.pi * doy / 365.25)
    features["doy_cos"] = math.cos(2.0 * math.pi * doy / 365.25)

    return features, raw_stats


# ---------------------------------------------------------------------------
# Plausibilitäts- & Ausreißer-Leitplanken
# ---------------------------------------------------------------------------

def apply_guardrails(
    var: str,
    pred: float,
    raw_median: float | None,
    raw_max: float | None,
) -> float:
    """Fängt Ausreißer ab und fällt im Zweifel auf den Rohmodell-Median zurück."""
    if raw_median is None or math.isnan(pred) or math.isinf(pred):
        return raw_median if raw_median is not None else 0.0

    if var == "temp_c":
        if abs(pred - raw_median) > 8.0 or pred < -40.0 or pred > 45.0:
            return raw_median
        return pred

    if var == "wind_speed_kmh":
        clamped = max(0.0, pred)
        if clamped > 180.0 or abs(clamped - raw_median) > 45.0:
            return max(0.0, raw_median)
        return clamped

    if var == "precip_mm":
        if raw_max is not None and raw_max == 0.0:
            return 0.0
        clamped = max(0.0, pred)
        if clamped > 120.0:
            return max(0.0, raw_median)
        return clamped

    return pred


# ---------------------------------------------------------------------------
# Training, Baseline-Vergleich & Fallback
# ---------------------------------------------------------------------------

def train_and_evaluate(
    records: list[dict[str, Any]],
    model_ids: list[str],
) -> tuple[dict[str, Any], dict[str, dict[str, Any]], list[str]]:
    """Trainiert LightGBM pro Zielvariable mit chronologischem 80/20-Split."""
    import numpy as np
    import pandas as pd
    from lightgbm import LGBMRegressor
    from sklearn.metrics import mean_absolute_error, root_mean_squared_error

    feature_cols = get_feature_columns(model_ids)
    trained_models: dict[str, Any] = {}
    metrics: dict[str, dict[str, Any]] = {}

    for var in TARGET_VARS:
        x_rows: list[dict[str, float]] = []
        y_vals: list[float] = []
        base_vals: list[float] = []

        for rec in records:
            target = rec["targets"].get(var)
            if target is None:
                continue
            feat, stats = build_feature_row(rec["valid_time_utc"], rec["models"], model_ids)
            raw_med = stats[var]["median"]
            if raw_med is None:
                continue
            x_rows.append(feat)
            y_vals.append(float(target))
            base_vals.append(float(raw_med))

        if len(x_rows) < 40:
            metrics[var] = {
                "ml_mae": None,
                "baseline_mae": None,
                "ml_rmse": None,
                "baseline_rmse": None,
                "skill_pct": 0.0,
                "fallback_active": True,
                "fallback_reason": f"Zu wenig Trainingszeilen ({len(x_rows)} < 40)",
                "train_rows": len(x_rows),
                "val_rows": 0,
            }
            continue

        df_x = pd.DataFrame(x_rows, columns=feature_cols)
        y_arr = np.array(y_vals, dtype=float)
        base_arr = np.array(base_vals, dtype=float)

        split_idx = max(1, int(len(df_x) * 0.8))
        x_train, x_val = df_x.iloc[:split_idx], df_x.iloc[split_idx:]
        y_train, y_val = y_arr[:split_idx], y_arr[split_idx:]
        base_val = base_arr[split_idx:]

        model = LGBMRegressor(
            n_estimators=80,
            max_depth=4,
            learning_rate=0.06,
            num_leaves=15,
            min_child_samples=15,
            subsample=0.8,
            colsample_bytree=0.8,
            random_state=42,
            verbosity=-1,
        )
        model.fit(x_train, y_train)
        pred_val = model.predict(x_val)

        if var in ("wind_speed_kmh", "precip_mm"):
            pred_val = np.clip(pred_val, 0.0, None)

        ml_mae = float(mean_absolute_error(y_val, pred_val))
        base_mae = float(mean_absolute_error(y_val, base_val))
        ml_rmse = float(root_mean_squared_error(y_val, pred_val))
        base_rmse = float(root_mean_squared_error(y_val, base_val))

        skill_pct = round((1.0 - (ml_mae / base_mae)) * 100.0, 1) if base_mae > 1e-6 else 0.0
        fallback_active = bool(base_mae > 0.05 and ml_mae > base_mae * 1.05)
        fallback_reason = (
            f"Drift-Guardrail: ML-MAE ({ml_mae:.2f}) > 105% Baseline-MAE ({base_mae:.2f})"
            if fallback_active
            else None
        )

        # Für bessere Aktualität nach Validierung auf allen verfügbaren Zeilen nachtrainieren
        if not fallback_active:
            model.fit(df_x, y_arr)
            trained_models[var] = model

        metrics[var] = {
            "ml_mae": round(ml_mae, 3),
            "baseline_mae": round(base_mae, 3),
            "ml_rmse": round(ml_rmse, 3),
            "baseline_rmse": round(base_rmse, 3),
            "skill_pct": skill_pct,
            "fallback_active": fallback_active,
            "fallback_reason": fallback_reason,
            "train_rows": int(len(x_train)),
            "val_rows": int(len(x_val)),
        }

    return trained_models, metrics, feature_cols


# ---------------------------------------------------------------------------
# Tages-Aggregation & Export-Struktur
# ---------------------------------------------------------------------------

def _aggregate_daily(
    hourly_items: list[dict[str, Any]],
    ml_day_limit: int,
    ml_day_mode: str | None,
    trend_mode: str,
) -> list[dict[str, Any]]:
    by_day: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in hourly_items:
        day_key = item["time_local"][:10]
        by_day[day_key].append(item)

    daily: list[dict[str, Any]] = []
    for day_idx, day_key in enumerate(sorted(by_day.keys())[:7]):
        rows = by_day[day_key]
        temps = [r["temp_c"] for r in rows if r.get("temp_c") is not None]
        raw_tmins = [r["temp_min_c"] for r in rows if r.get("temp_min_c") is not None]
        raw_tmaxs = [r["temp_max_c"] for r in rows if r.get("temp_max_c") is not None]
        precips = [r["precip_mm"] for r in rows if r.get("precip_mm") is not None]
        snows = [r["snowfall_cm"] for r in rows if r.get("snowfall_cm") is not None]
        winds = [r["wind_speed_kmh"] for r in rows if r.get("wind_speed_kmh") is not None]
        gusts = [r["wind_gust_kmh"] for r in rows if r.get("wind_gust_kmh") is not None]
        clouds = [r["cloud_cover_pct"] for r in rows if r.get("cloud_cover_pct") is not None]
        snowlines = [r["snowline_m"] for r in rows if r.get("snowline_m") is not None]

        mode = ml_day_mode if (ml_day_mode and day_idx < ml_day_limit) else trend_mode
        entry: dict[str, Any] = {
            "date": day_key,
            "mode": mode,
            "hours_count": len(rows),
            "temp_min_c": _round_or_none(min(temps) if temps else None),
            "temp_max_c": _round_or_none(max(temps) if temps else None),
            "spread_min_c": _round_or_none(min(raw_tmins) if raw_tmins else None),
            "spread_max_c": _round_or_none(max(raw_tmaxs) if raw_tmaxs else None),
            "precip_sum_mm": _round_or_none(sum(precips) if precips else 0.0),
            "snowfall_sum_cm": _round_or_none(sum(snows) if snows else 0.0),
            "wind_max_kmh": _round_or_none(max(winds) if winds else None),
            "gust_max_kmh": _round_or_none(max(gusts) if gusts else None),
            "cloud_avg_pct": _round_or_none(_mean(clouds), 0),
            "snowline_min_m": int(min(snowlines)) if snowlines else None,
            "snowline_max_m": int(max(snowlines)) if snowlines else None,
        }
        daily.append(entry)
    return daily


def _compact_model_temps(models_data: dict[str, dict[str, Any]], model_ids: list[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for m_id in model_ids:
        m = models_data.get(m_id)
        if not m:
            continue
        out[m_id] = {
            "t": _round_or_none(m.get("temp_c")),
            "p": _round_or_none(m.get("precip_mm")),
            "w": _round_or_none(m.get("wind_speed_kmh")),
        }
    return out


# ---------------------------------------------------------------------------
# Hauptlauf
# ---------------------------------------------------------------------------

def run_pipeline() -> int:
    started_at_utc = utc_now_iso()
    config = load_config()
    db_path = get_db_path(config)
    output_path = PROJECT_ROOT / config["storage"]["forecast_output_path"]
    output_path.parent.mkdir(parents=True, exist_ok=True)

    sterzing_cfg = config["targets"]["sterzing"]
    rosskopf_cfg = config["targets"]["rosskopf"]
    model_list = config.get("models", {}).get("list", [])
    model_ids = [str(m["id"]) for m in model_list if m.get("id")]
    model_labels = {str(m["id"]): str(m.get("label", m["id"])) for m in model_list if m.get("id")}

    conn = connect_db(db_path)
    init_db(conn)
    _ensure_metrics_table(conn)

    sterzing_run_utc, sterzing_fc = load_latest_forecasts(conn, "sterzing")
    rosskopf_run_utc, rosskopf_fc = load_latest_forecasts(conn, "rosskopf")
    latest_obs = load_latest_sterzing_observation(conn)

    if not sterzing_fc:
        msg = "Keine Modellvorhersagen für Sterzing in SQLite gefunden (erst Phase 3 ausführen)."
        print(f"[ERROR] {msg}")
        log_ingest_run(conn, started_at_utc, JOB_NAME, "error", 0, msg)
        conn.close()
        return 1

    # 1. Live-Paare prüfen (Übergang BETA -> LIVE für 37100MS)
    live_pairs = load_live_sterzing_pairs(conn)
    live_pairs_count = len({p["valid_time_utc"] for p in live_pairs})

    ml_mode = "fallback"
    beta_badge = True
    evaluation_source = "none"
    global_fallback_reason: str | None = None
    trained_models: dict[str, Any] = {}
    metrics: dict[str, dict[str, Any]] = {}
    feature_cols: list[str] = get_feature_columns(model_ids)

    try:
        import lightgbm  # noqa: F401
        import pandas as pd

        if live_pairs_count >= LIVE_PAIRS_REQUIRED:
            ml_mode = "live"
            beta_badge = False
            evaluation_source = "live_37100MS"
            training_records = live_pairs
        else:
            ml_mode = "beta"
            beta_badge = True
            evaluation_source = "proxy_validation"
            training_records = fetch_beta_history(sterzing_cfg, model_ids, BETA_HISTORY_DAYS)

        trained_models, metrics, feature_cols = train_and_evaluate(training_records, model_ids)
        if not trained_models:
            ml_mode = "fallback"
            global_fallback_reason = "Keine Variable hat die Validierung bestanden – Rohmodell-Median aktiv."
    except Exception as exc:
        pd = None
        ml_mode = "fallback"
        beta_badge = True
        evaluation_source = "error_fallback"
        global_fallback_reason = f"ML-Fallback aktiviert: {exc}"
        for var in TARGET_VARS:
            metrics[var] = {
                "ml_mae": None,
                "baseline_mae": None,
                "ml_rmse": None,
                "baseline_rmse": None,
                "skill_pct": 0.0,
                "fallback_active": True,
                "fallback_reason": global_fallback_reason,
                "train_rows": 0,
                "val_rows": 0,
            }

    # 2. Sterzing 0–48 h (ML / Beta / Fallback) + Tag 3–7 (unkorrigierter Trend)
    sterzing_elev = float(sterzing_cfg["elevation_m"])
    sterzing_all_hours: list[dict[str, Any]] = []
    sterzing_temp_by_vt: dict[str, float] = {}

    for vt in sorted(sterzing_fc.keys()):
        entry = sterzing_fc[vt]
        lead_h = int(entry["lead_hours"])
        m_data = entry["models"]
        local_dt = _utc_to_rome(_parse_utc(vt))
        feat, raw_stats = build_feature_row(vt, m_data, model_ids)

        raw_temp_med = raw_stats["temp_c"]["median"]
        raw_wind_med = raw_stats["wind_speed_kmh"]["median"]
        raw_precip_med = raw_stats["precip_mm"]["median"]
        raw_precip_max = raw_stats["precip_mm"]["max"]

        gust_vals = [float(m["wind_gust_kmh"]) for m in m_data.values() if m.get("wind_gust_kmh") is not None]
        rh_vals = [float(m["rel_humidity_pct"]) for m in m_data.values() if m.get("rel_humidity_pct") is not None]
        cloud_vals = [float(m["cloud_cover_pct"]) for m in m_data.values() if m.get("cloud_cover_pct") is not None]
        fl_vals = [float(m["freezing_level_m"]) for m in m_data.values() if m.get("freezing_level_m") is not None]
        snow_vals = [float(m["snowfall_cm"]) for m in m_data.values() if m.get("snowfall_cm") is not None]

        # Standard: Rohmodell-Median
        pred_temp = raw_temp_med
        pred_wind = raw_wind_med
        pred_precip = raw_precip_med
        source_mode = "raw_multi_model_trend"

        if 0 <= lead_h < 48:
            used_any_ml = False
            if pd is not None and trained_models:
                x_row = pd.DataFrame([feat], columns=feature_cols)
                if "temp_c" in trained_models and not metrics["temp_c"]["fallback_active"]:
                    p = float(trained_models["temp_c"].predict(x_row)[0])
                    pred_temp = apply_guardrails("temp_c", p, raw_temp_med, raw_stats["temp_c"]["max"])
                    used_any_ml = True
                if "wind_speed_kmh" in trained_models and not metrics["wind_speed_kmh"]["fallback_active"]:
                    p = float(trained_models["wind_speed_kmh"].predict(x_row)[0])
                    pred_wind = apply_guardrails("wind_speed_kmh", p, raw_wind_med, raw_stats["wind_speed_kmh"]["max"])
                    used_any_ml = True
                if "precip_mm" in trained_models and not metrics["precip_mm"]["fallback_active"]:
                    p = float(trained_models["precip_mm"].predict(x_row)[0])
                    pred_precip = apply_guardrails("precip_mm", p, raw_precip_med, raw_precip_max)
                    used_any_ml = True

            if used_any_ml and ml_mode == "live":
                source_mode = "ml_live"
            elif used_any_ml and ml_mode == "beta":
                source_mode = "ml_beta"
            else:
                source_mode = "fallback_raw"

        fl_med = _median(fl_vals)
        snowline_m = _estimate_snowline_m(fl_med, pred_temp, sterzing_elev)

        if pred_temp is not None:
            sterzing_temp_by_vt[vt] = pred_temp

        sterzing_all_hours.append(
            {
                "time_utc": vt,
                "time_local": local_dt.strftime("%Y-%m-%dT%H:%M"),
                "lead_hours": lead_h,
                "source_mode": source_mode,
                "temp_c": _round_or_none(pred_temp),
                "temp_raw_median_c": _round_or_none(raw_temp_med),
                "temp_min_c": _round_or_none(raw_stats["temp_c"]["min"]),
                "temp_max_c": _round_or_none(raw_stats["temp_c"]["max"]),
                "precip_mm": _round_or_none(pred_precip),
                "precip_raw_median_mm": _round_or_none(raw_precip_med),
                "snowfall_cm": _round_or_none(_median(snow_vals)),
                "wind_speed_kmh": _round_or_none(pred_wind),
                "wind_gust_kmh": _round_or_none(_median(gust_vals)),
                "rel_humidity_pct": _round_or_none(_median(rh_vals), 0),
                "cloud_cover_pct": _round_or_none(_median(cloud_vals), 0),
                "freezing_level_m": int(round(fl_med)) if fl_med is not None else None,
                "snowline_m": snowline_m,
                "models": _compact_model_temps(m_data, model_ids),
            }
        )

    sterzing_hourly_48h = [h for h in sterzing_all_hours if 0 <= h["lead_hours"] < 48]
    ml_day_mode = "ml_live" if ml_mode == "live" else ("ml_beta" if ml_mode == "beta" else "fallback_raw")
    sterzing_daily_7d = _aggregate_daily(
        sterzing_all_hours,
        ml_day_limit=2,
        ml_day_mode=ml_day_mode,
        trend_mode="raw_multi_model_trend",
    )

    # 3. Rosskopf Bergstation (1.860 m) – STRIKT OHNE ML (ml_enabled: false)
    rosskopf_elev = float(rosskopf_cfg["elevation_m"])
    rosskopf_all_hours: list[dict[str, Any]] = []
    for vt in sorted(rosskopf_fc.keys()):
        entry = rosskopf_fc[vt]
        lead_h = int(entry["lead_hours"])
        m_data = entry["models"]
        local_dt = _utc_to_rome(_parse_utc(vt))

        t_vals = [float(m["temp_c"]) for m in m_data.values() if m.get("temp_c") is not None]
        p_vals = [float(m["precip_mm"]) for m in m_data.values() if m.get("precip_mm") is not None]
        s_vals = [float(m["snowfall_cm"]) for m in m_data.values() if m.get("snowfall_cm") is not None]
        w_vals = [float(m["wind_speed_kmh"]) for m in m_data.values() if m.get("wind_speed_kmh") is not None]
        g_vals = [float(m["wind_gust_kmh"]) for m in m_data.values() if m.get("wind_gust_kmh") is not None]
        rh_vals = [float(m["rel_humidity_pct"]) for m in m_data.values() if m.get("rel_humidity_pct") is not None]
        c_vals = [float(m["cloud_cover_pct"]) for m in m_data.values() if m.get("cloud_cover_pct") is not None]
        fl_vals = [float(m["freezing_level_m"]) for m in m_data.values() if m.get("freezing_level_m") is not None]

        t_med = _median(t_vals)
        fl_med = _median(fl_vals)
        sterzing_t = sterzing_temp_by_vt.get(vt)
        snowline_m = _estimate_snowline_m(fl_med, sterzing_t, sterzing_elev)
        temp_diff = (t_med - sterzing_t) if (t_med is not None and sterzing_t is not None) else None

        rosskopf_all_hours.append(
            {
                "time_utc": vt,
                "time_local": local_dt.strftime("%Y-%m-%dT%H:%M"),
                "lead_hours": lead_h,
                "source_mode": "raw_multi_model_proxy",
                "temp_c": _round_or_none(t_med),
                "temp_min_c": _round_or_none(min(t_vals) if t_vals else None),
                "temp_max_c": _round_or_none(max(t_vals) if t_vals else None),
                "temp_diff_vs_sterzing_c": _round_or_none(temp_diff),
                "precip_mm": _round_or_none(_median(p_vals)),
                "snowfall_cm": _round_or_none(_median(s_vals)),
                "wind_speed_kmh": _round_or_none(_median(w_vals)),
                "wind_gust_kmh": _round_or_none(_median(g_vals)),
                "rel_humidity_pct": _round_or_none(_median(rh_vals), 0),
                "cloud_cover_pct": _round_or_none(_median(c_vals), 0),
                "freezing_level_m": int(round(fl_med)) if fl_med is not None else None,
                "snowline_m": snowline_m,
                "above_snowline": bool(snowline_m is not None and rosskopf_elev >= snowline_m),
                "models": _compact_model_temps(m_data, model_ids),
            }
        )

    rosskopf_hourly_48h = [h for h in rosskopf_all_hours if 0 <= h["lead_hours"] < 48]
    rosskopf_daily_7d = _aggregate_daily(
        rosskopf_all_hours,
        ml_day_limit=0,
        ml_day_mode=None,
        trend_mode="raw_multi_model_proxy",
    )

    # 4. Metriken in SQLite protokollieren
    now_utc = utc_now_iso()
    any_fallback = ml_mode == "fallback" or any(m["fallback_active"] for m in metrics.values())
    for var, m_info in metrics.items():
        conn.execute(
            """
            INSERT INTO ml_metrics (
                evaluated_at_utc, ml_mode, evaluation_source,
                live_pairs_count, target_var,
                ml_mae, baseline_mae, ml_rmse, baseline_rmse, fallback_active
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                now_utc,
                ml_mode,
                evaluation_source,
                live_pairs_count,
                var,
                m_info["ml_mae"],
                m_info["baseline_mae"],
                m_info["ml_rmse"],
                m_info["baseline_rmse"],
                1 if m_info["fallback_active"] else 0,
            ),
        )
    conn.commit()

    # 5. forecast.json exportieren
    payload = {
        "schema_version": "1.0",
        "generated_at_utc": now_utc,
        "generated_at_local": _utc_to_rome(_parse_utc(now_utc)).strftime("%Y-%m-%dT%H:%M"),
        "timezone": config["project"].get("timezone", "Europe/Rome"),
        "model_run_utc": {
            "sterzing": sterzing_run_utc,
            "rosskopf": rosskopf_run_utc,
        },
        "models_meta": [
            {"id": m_id, "label": model_labels[m_id]} for m_id in model_ids
        ],
        "status": {
            "ml_mode": ml_mode,
            "beta_badge": beta_badge,
            "evaluation_source": evaluation_source,
            "live_pairs_count": live_pairs_count,
            "live_pairs_required": LIVE_PAIRS_REQUIRED,
            "fallback_active": any_fallback,
            "fallback_reason": global_fallback_reason,
            "metrics": metrics,
        },
        "locations": {
            "sterzing": {
                "id": "sterzing",
                "name": sterzing_cfg["name"],
                "station_code": sterzing_cfg["station_code"],
                "lat": sterzing_cfg["lat"],
                "lon": sterzing_cfg["lon"],
                "elevation_m": sterzing_cfg["elevation_m"],
                "ml_enabled": True,
                "ml_horizon_hours": 48,
                "latest_observation": latest_obs,
                "hourly_48h": sterzing_hourly_48h,
                "daily_7d": sterzing_daily_7d,
            },
            "rosskopf": {
                "id": "rosskopf",
                "name": rosskopf_cfg["name"],
                "station_code": None,
                "lat": rosskopf_cfg["lat"],
                "lon": rosskopf_cfg["lon"],
                "elevation_m": rosskopf_cfg["elevation_m"],
                "ml_enabled": False,
                "disclaimer_de": rosskopf_cfg["disclaimer_de"],
                "hourly_48h": rosskopf_hourly_48h,
                "daily_7d": rosskopf_daily_7d,
            },
        },
    }

    with output_path.open("w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)

    size_kb = output_path.stat().st_size / 1024.0
    summary_msg = (
        f"Export OK ({ml_mode.upper()}, live_pairs={live_pairs_count}/{LIVE_PAIRS_REQUIRED}, "
        f"fallback={any_fallback}, {size_kb:.1f} KB)"
    )
    log_ingest_run(conn, started_at_utc, JOB_NAME, "ok", len(sterzing_hourly_48h), summary_msg)
    conn.close()

    print("\n=== ML-Pipeline & Export abgeschlossen ===")
    print(f"Ausgabe   : {output_path.relative_to(PROJECT_ROOT)} ({size_kb:.1f} KB)")
    print(f"ML-Modus  : {ml_mode.upper()} | BETA-Badge: {beta_badge} | Quelle: {evaluation_source}")
    print(f"Live-Paare: {live_pairs_count} / {LIVE_PAIRS_REQUIRED} (für Sterzing 37100MS)")
    print(f"Fallback  : {'AKTIV' if any_fallback else 'inaktiv'}")
    if global_fallback_reason:
        print(f"Grund     : {global_fallback_reason}")
    print()
    print(f"{'Variable':<16} {'ML-MAE':>8} {'Base-MAE':>9} {'ML-RMSE':>8} {'Base-RMSE':>10} {'Skill':>8} {'Fallback':>10}")
    print("-" * 76)
    for var in TARGET_VARS:
        m = metrics[var]
        fb = "JA" if m["fallback_active"] else "nein"
        ml_mae_s = f"{m['ml_mae']:.3f}" if m["ml_mae"] is not None else "--"
        b_mae_s = f"{m['baseline_mae']:.3f}" if m["baseline_mae"] is not None else "--"
        ml_rmse_s = f"{m['ml_rmse']:.3f}" if m["ml_rmse"] is not None else "--"
        b_rmse_s = f"{m['baseline_rmse']:.3f}" if m["baseline_rmse"] is not None else "--"
        print(f"{var:<16} {ml_mae_s:>8} {b_mae_s:>9} {ml_rmse_s:>8} {b_rmse_s:>10} {m['skill_pct']:>7.1f}% {fb:>10}")
    print()
    print(f"Sterzing  : {len(sterzing_hourly_48h)} h (0-48h) | {len(sterzing_daily_7d)} Tage (Tag 3-7 Rohmodell-Trend)")
    print(f"Rosskopf  : {len(rosskopf_hourly_48h)} h (0-48h) | {len(rosskopf_daily_7d)} Tage | ml_enabled: false (Proxy)")
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(run_pipeline())
