"""Multi-Modell-Ingest für Sterzing Stadt (939 m) und Rosskopf Bergstation (1.860 m).

Nutzt die modulare Schnittstelle aus `scripts/model_providers.py` (Option C:
Open-Meteo JSON-API, später um GRIB2 erweiterbar) und speichert alle
Vorhersageläufe dedupliziert in `data/weather_archive.sqlite`.

Rosskopf wird strikt als Proxy ohne ML (`ROSSKOPF_PROXY`, `ml_enabled = 0`)
gekennzeichnet – es findet dort kein ML-Training statt.
"""

from __future__ import annotations

import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Erlaubt sowohl `python scripts/ingest_models.py`
# als auch `python -m scripts.ingest_models`.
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
from scripts.model_providers import ForecastPoint, get_provider

JOB_NAME = "ingest_models"
TARGET_IDS = ("sterzing", "rosskopf")


def current_run_hour_utc_iso() -> str:
    """Rundet den aktuellen UTC-Zeitpunkt auf die volle Stunde (für Lauf-Deduplizierung)."""
    now = datetime.now(timezone.utc)
    return now.replace(minute=0, second=0, microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


def upsert_rosskopf_proxy_metadata(conn, rosskopf_cfg: dict[str, Any], now_utc: str) -> None:
    """Speichert die ausdrückliche Proxy-Kennzeichnung (ml_enabled = 0) für Rosskopf."""
    conn.execute(
        """
        INSERT INTO stations (
            station_code, station_id, name, source, role,
            lat, lon, elevation_m, ml_enabled, updated_at_utc
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(station_code) DO UPDATE SET
            station_id = excluded.station_id,
            name = excluded.name,
            source = excluded.source,
            role = excluded.role,
            lat = excluded.lat,
            lon = excluded.lon,
            elevation_m = excluded.elevation_m,
            ml_enabled = 0,
            updated_at_utc = excluded.updated_at_utc
        """,
        (
            "ROSSKOPF_PROXY",
            str(rosskopf_cfg.get("id", "rosskopf")),
            str(rosskopf_cfg.get("name", "Rosskopf Bergstation")),
            str(rosskopf_cfg.get("source", "open_meteo_proxy")),
            "mountain_proxy",
            float(rosskopf_cfg["lat"]),
            float(rosskopf_cfg["lon"]),
            float(rosskopf_cfg["elevation_m"]),
            0,  # Strikte Leitplanke: KEIN Fake-ML für Rosskopf!
            now_utc,
        ),
    )


def upsert_forecast_points(conn, points: list[ForecastPoint], now_utc: str) -> int:
    """Speichert alle Modell-Vorhersagepunkte dedupliziert in model_forecasts."""
    rows = [
        (
            p.location_id,
            p.model_name,
            p.run_time_utc,
            p.valid_time_utc,
            p.lead_hours,
            p.source_provider,
            p.temp_c,
            p.precip_mm,
            p.wind_speed_kmh,
            p.wind_gust_kmh,
            p.rel_humidity_pct,
            p.cloud_cover_pct,
            p.freezing_level_m,
            p.snowfall_cm,
            now_utc,
        )
        for p in points
    ]
    conn.executemany(
        """
        INSERT INTO model_forecasts (
            location_id, model_name, run_time_utc, valid_time_utc,
            lead_hours, source_provider,
            temp_c, precip_mm, wind_speed_kmh, wind_gust_kmh,
            rel_humidity_pct, cloud_cover_pct, freezing_level_m, snowfall_cm,
            ingested_at_utc
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(location_id, model_name, run_time_utc, valid_time_utc) DO UPDATE SET
            lead_hours = excluded.lead_hours,
            source_provider = excluded.source_provider,
            temp_c = excluded.temp_c,
            precip_mm = excluded.precip_mm,
            wind_speed_kmh = excluded.wind_speed_kmh,
            wind_gust_kmh = excluded.wind_gust_kmh,
            rel_humidity_pct = excluded.rel_humidity_pct,
            cloud_cover_pct = excluded.cloud_cover_pct,
            freezing_level_m = excluded.freezing_level_m,
            snowfall_cm = excluded.snowfall_cm,
            ingested_at_utc = excluded.ingested_at_utc
        """,
        rows,
    )
    return len(rows)


def _format_location_summary(
    label: str,
    note: str,
    model_labels: dict[str, str],
    points: list[ForecastPoint],
) -> list[str]:
    by_model: dict[str, list[ForecastPoint]] = defaultdict(list)
    for pt in points:
        by_model[pt.model_name].append(pt)

    lines = [f"{label} – {note}"]
    lines.append(f"{'Modell':<22} {'Stunden':>7} {'Max Lead':>9} {'T (lead 0-1h)':>15} {'N (0-24h)':>11}")
    lines.append("-" * 68)
    for model_id, display in model_labels.items():
        pts = sorted(by_model.get(model_id, []), key=lambda x: x.lead_hours)
        if not pts:
            lines.append(f"{display:<22} {0:>7} {'--':>9} {'--':>15} {'--':>11}")
            continue
        max_lead = max(p.lead_hours for p in pts)
        near_pt = next((p for p in pts if p.lead_hours in (0, 1) and p.temp_c is not None), None)
        near_temp = f"{near_pt.temp_c:.1f} °C" if near_pt is not None else "--"
        precip_24 = [p.precip_mm for p in pts if 0 <= p.lead_hours < 24 and p.precip_mm is not None]
        precip_str = f"{sum(precip_24):.1f} mm" if precip_24 else "--"
        lines.append(
            f"{display:<22} {len(pts):>7} {f'+{max_lead} h':>9} {near_temp:>15} {precip_str:>11}"
        )
    return lines


def run_ingest() -> int:
    started_at_utc = utc_now_iso()
    run_time_utc = current_run_hour_utc_iso()
    config = load_config()
    db_path = get_db_path(config)

    models_cfg = config.get("models", {})
    provider_name = str(models_cfg.get("provider", "open_meteo"))
    forecast_days = int(models_cfg.get("forecast_days", 7))
    model_list = models_cfg.get("list", [])
    model_ids = [str(m["id"]) for m in model_list if m.get("id")]
    model_labels = {str(m["id"]): str(m.get("label", m["id"])) for m in model_list if m.get("id")}

    if not model_ids:
        print("[ERROR] Keine Modelle in config/stations.json unter 'models.list' definiert.")
        return 1

    provider = get_provider(provider_name)
    targets = config.get("targets", {})
    conn = connect_db(db_path)
    init_db(conn)

    now_utc = utc_now_iso()
    if isinstance(targets.get("rosskopf"), dict):
        upsert_rosskopf_proxy_metadata(conn, targets["rosskopf"], now_utc)
        conn.commit()

    total_written = 0
    warnings: list[str] = []
    collected_by_loc: dict[str, list[ForecastPoint]] = {}

    for target_id in TARGET_IDS:
        loc_cfg = targets.get(target_id)
        if not isinstance(loc_cfg, dict):
            warn = f"Zielstandort '{target_id}' fehlt in config/stations.json."
            print(f"[WARN] {warn}")
            warnings.append(warn)
            continue

        try:
            points = provider.fetch_location(
                location_cfg=loc_cfg,
                model_ids=model_ids,
                forecast_days=forecast_days,
                run_time_utc=run_time_utc,
            )
            written = upsert_forecast_points(conn, points, now_utc)
            conn.commit()
            total_written += written
            collected_by_loc[target_id] = points
        except Exception as exc:
            warn = f"Fehler beim Modell-Abruf für '{target_id}': {exc}"
            print(f"[WARN] {warn}")
            warnings.append(warn)

    if total_written == 0:
        msg = "Keine Modellvorhersagen gespeichert. " + " | ".join(warnings)
        print(f"[ERROR] {msg}")
        log_ingest_run(conn, started_at_utc, JOB_NAME, "error", 0, msg)
        conn.close()
        return 1

    status = "partial" if warnings else "ok"
    message = (
        "; ".join(warnings)
        if warnings
        else f"{total_written} Prognosezeilen gespeichert (Lauf {run_time_utc}, Provider {provider.provider_name})"
    )
    log_ingest_run(conn, started_at_utc, JOB_NAME, status, total_written, message)

    total_rows_db = conn.execute("SELECT COUNT(*) FROM model_forecasts").fetchone()[0]
    sterzing_obs = conn.execute(
        """
        SELECT temp_c, observed_at_local
        FROM observations
        WHERE station_code = '37100MS'
        ORDER BY observed_at_utc DESC
        LIMIT 1
        """
    ).fetchone()
    conn.close()

    print("\n=== Multi-Modell-Ingest abgeschlossen ===")
    print(f"Datenbank : {db_path.relative_to(PROJECT_ROOT)}")
    print(f"Provider  : {provider.provider_name} | Lauf (UTC): {run_time_utc}")
    print(f"Status    : {status.upper()} ({total_written} Zeilen geschrieben | {total_rows_db} Zeilen gesamt)")

    if "sterzing" in collected_by_loc:
        obs_note = "ML-Ziel 37100MS (939 m)"
        if sterzing_obs and sterzing_obs["temp_c"] is not None:
            obs_note += f", aktuell gemessen: {sterzing_obs['temp_c']:.1f} °C ({sterzing_obs['observed_at_local']})"
        print()
        for line in _format_location_summary(
            "Sterzing Stadt",
            obs_note,
            model_labels,
            collected_by_loc["sterzing"],
        ):
            print(line)

    if "rosskopf" in collected_by_loc:
        print()
        for line in _format_location_summary(
            "Rosskopf Bergstation",
            "Proxy 1.860 m (ml_enabled: false – kein ML-Training)",
            model_labels,
            collected_by_loc["rosskopf"],
        ):
            print(line)

    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(run_ingest())
