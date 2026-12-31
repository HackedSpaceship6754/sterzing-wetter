"""Messdaten-Ingest für Sterzing (37100MS) und Südtiroler Referenzstationen.

Ruft die offizielle, kostenlose SIAG/Südtirol-Wetter-API ohne API-Key ab,
wandelt Zeitstempel sauber nach UTC um und speichert Messwerte dedupliziert
in `data/weather_archive.sqlite`.
"""

from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# Erlaubt sowohl `python scripts/ingest_observations.py`
# als auch `python -m scripts.ingest_observations`.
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

SIAG_STATIONS_URL = "https://weather.services.siag.it/api/v2/station?lang=de"
USER_AGENT = "sterzing-wetter/0.2"
JOB_NAME = "ingest_observations"


def parse_float(value: Any) -> float | None:
    """Konvertiert Zahlenwerte robust (inkl. Komma-Dezimal und '--')."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if not text or text == "--":
        return None
    normalized = text.replace(",", ".")
    try:
        return float(normalized)
    except ValueError:
        return None


def parse_text(value: Any) -> str | None:
    """Bereinigt Textfelder und bildet leere Werte oder '--' auf None ab."""
    if value is None:
        return None
    text = str(value).strip()
    if not text or text == "--":
        return None
    return text


def _last_sunday(year: int, month: int) -> int:
    """Berechnet den Tag des letzten Sonntags im angegebenen Monat."""
    if month == 12:
        next_month = datetime(year + 1, 1, 1)
    else:
        next_month = datetime(year, month + 1, 1)
    last_day = next_month - timedelta(days=1)
    # weekday(): Mo=0 ... So=6
    offset = (last_day.weekday() + 1) % 7
    return last_day.day - offset


def _eu_rome_offset_hours(local_dt: datetime) -> int:
    """Exakte EU-CET/CEST-Fallback-Berechnung für Europe/Rome (ohne tzdata)."""
    year = local_dt.year
    dst_start_utc = datetime(year, 3, _last_sunday(year, 3), 1, 0, 0)
    dst_end_utc = datetime(year, 10, _last_sunday(year, 10), 1, 0, 0)
    # Lokalzeit beim Start: 02:00 CET -> 03:00 CEST; beim Ende: 03:00 CEST -> 02:00 CET
    approx_utc_if_cet = local_dt - timedelta(hours=1)
    if dst_start_utc <= approx_utc_if_cet < dst_end_utc:
        return 2
    return 1


def rome_local_to_utc_iso(local_iso: str) -> str:
    """Wandelt einen naiven Europe/Rome-Zeitstempel (YYYY-MM-DDTHH:MM:SS) in UTC um."""
    cleaned = local_iso.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1]
    local_dt = datetime.fromisoformat(cleaned)
    if local_dt.tzinfo is not None:
        utc_dt = local_dt.astimezone(timezone.utc)
        return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

    try:
        rome_tz = ZoneInfo("Europe/Rome")
        utc_dt = local_dt.replace(tzinfo=rome_tz).astimezone(timezone.utc)
    except ZoneInfoNotFoundError:
        offset_h = _eu_rome_offset_hours(local_dt)
        utc_dt = local_dt - timedelta(hours=offset_h)
        utc_dt = utc_dt.replace(tzinfo=timezone.utc)

    return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def fetch_siag_stations(
    url: str = SIAG_STATIONS_URL,
    retries: int = 3,
    timeout: int = 15,
) -> list[dict[str, Any]]:
    """Ruft die aktuelle Stationsliste von der SIAG-API mit Retries ab."""
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as response:
                payload = json.loads(response.read().decode("utf-8"))
            rows = payload.get("rows")
            if not isinstance(rows, list):
                raise ValueError("Unerwartetes JSON-Format: Schlüssel 'rows' fehlt.")
            return rows
        except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
            last_error = exc
            if attempt < retries:
                wait_seconds = 2 ** (attempt - 1)  # 1s, 2s
                print(
                    f"[WARN] API-Abruf fehlgeschlagen (Versuch {attempt}/{retries}): {exc} "
                    f"– nächster Versuch in {wait_seconds}s ..."
                )
                time.sleep(wait_seconds)
    raise RuntimeError(f"SIAG-API nach {retries} Versuchen nicht erreichbar: {last_error}")


def collect_target_stations(config: dict[str, Any]) -> list[dict[str, Any]]:
    """Sammelt alle aktivierten Südtirol-Open-Data-Stationen aus config/stations.json."""
    selected: list[dict[str, Any]] = []

    sterzing = config.get("targets", {}).get("sterzing")
    if (
        isinstance(sterzing, dict)
        and sterzing.get("source") == "suedtirol_opendata"
        and sterzing.get("station_code")
    ):
        selected.append(
            {
                "station_code": sterzing["station_code"],
                "station_id": sterzing.get("id", "sterzing"),
                "name": sterzing.get("name", "Sterzing Stadt"),
                "source": sterzing["source"],
                "role": sterzing.get("role", "primary_target"),
                "ml_enabled": 1 if sterzing.get("ml_enabled") else 0,
            }
        )

    for ref in config.get("reference_stations", []):
        if (
            ref.get("source") == "suedtirol_opendata"
            and ref.get("enabled") is True
            and ref.get("station_code")
        ):
            selected.append(
                {
                    "station_code": ref["station_code"],
                    "station_id": ref.get("id", ref["station_code"].lower()),
                    "name": ref.get("name", ref["station_code"]),
                    "source": ref["source"],
                    "role": "reference_station",
                    "ml_enabled": 0,
                }
            )

    return selected


def run_ingest() -> int:
    started_at_utc = utc_now_iso()
    config = load_config()
    db_path = get_db_path(config)
    target_stations = collect_target_stations(config)

    if not target_stations:
        print("[ERROR] Keine aktivierten Südtirol-Stationen in config/stations.json gefunden.")
        return 1

    conn = connect_db(db_path)
    init_db(conn)

    try:
        api_rows = fetch_siag_stations()
    except Exception as exc:
        msg = f"API-Fehler: {exc}"
        print(f"[ERROR] {msg}")
        log_ingest_run(conn, started_at_utc, JOB_NAME, "error", 0, msg)
        conn.close()
        return 1

    by_code: dict[str, dict[str, Any]] = {
        str(row["code"]).strip(): row for row in api_rows if row.get("code")
    }

    now_utc = utc_now_iso()
    rows_written = 0
    warnings: list[str] = []
    summary_rows: list[tuple[str, str, str, str, str, str, str]] = []

    for station in target_stations:
        code = station["station_code"]
        api_row = by_code.get(code)
        if api_row is None:
            warn = f"Station {code} ({station['name']}) fehlt in API-Antwort."
            print(f"[WARN] {warn}")
            warnings.append(warn)
            continue

        local_ts = parse_text(api_row.get("lastUpdated"))
        if not local_ts:
            warn = f"Station {code} ({station['name']}) hat keinen gültigen Zeitstempel."
            print(f"[WARN] {warn}")
            warnings.append(warn)
            continue

        try:
            utc_ts = rome_local_to_utc_iso(local_ts)
        except ValueError as exc:
            warn = f"Station {code}: ungültiger Zeitstempel '{local_ts}' ({exc})."
            print(f"[WARN] {warn}")
            warnings.append(warn)
            continue

        api_name = parse_text(api_row.get("name")) or station["name"]
        lat = parse_float(api_row.get("latitude"))
        lon = parse_float(api_row.get("longitude"))
        elevation_m = parse_float(api_row.get("altitude"))

        temp_c = parse_float(api_row.get("t"))
        rel_humidity_pct = parse_float(api_row.get("rh"))
        pressure_hpa = parse_float(api_row.get("p"))
        precip_mm = parse_float(api_row.get("n"))
        wind_speed_kmh = parse_float(api_row.get("ff"))
        wind_gust_kmh = parse_float(api_row.get("wMax"))
        wind_dir = parse_text(api_row.get("dd"))
        snow_depth_cm = parse_float(api_row.get("hs"))
        global_rad_wm2 = parse_float(api_row.get("gs"))
        sunshine_str = parse_text(api_row.get("sd"))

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
                ml_enabled = excluded.ml_enabled,
                updated_at_utc = excluded.updated_at_utc
            """,
            (
                code,
                station["station_id"],
                api_name,
                station["source"],
                station["role"],
                lat,
                lon,
                elevation_m,
                station["ml_enabled"],
                now_utc,
            ),
        )

        conn.execute(
            """
            INSERT INTO observations (
                station_code, observed_at_utc, observed_at_local, source,
                temp_c, rel_humidity_pct, pressure_hpa, precip_mm,
                wind_speed_kmh, wind_gust_kmh, wind_dir, snow_depth_cm,
                global_rad_wm2, sunshine_str, ingested_at_utc
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(station_code, observed_at_utc) DO UPDATE SET
                observed_at_local = excluded.observed_at_local,
                source = excluded.source,
                temp_c = excluded.temp_c,
                rel_humidity_pct = excluded.rel_humidity_pct,
                pressure_hpa = excluded.pressure_hpa,
                precip_mm = excluded.precip_mm,
                wind_speed_kmh = excluded.wind_speed_kmh,
                wind_gust_kmh = excluded.wind_gust_kmh,
                wind_dir = excluded.wind_dir,
                snow_depth_cm = excluded.snow_depth_cm,
                global_rad_wm2 = excluded.global_rad_wm2,
                sunshine_str = excluded.sunshine_str,
                ingested_at_utc = excluded.ingested_at_utc
            """,
            (
                code,
                utc_ts,
                local_ts,
                station["source"],
                temp_c,
                rel_humidity_pct,
                pressure_hpa,
                precip_mm,
                wind_speed_kmh,
                wind_gust_kmh,
                wind_dir,
                snow_depth_cm,
                global_rad_wm2,
                sunshine_str,
                now_utc,
            ),
        )
        rows_written += 1

        summary_rows.append(
            (
                code,
                api_name,
                local_ts,
                f"{temp_c:.1f}" if temp_c is not None else "--",
                f"{rel_humidity_pct:.0f}%" if rel_humidity_pct is not None else "--",
                f"{precip_mm:.1f}" if precip_mm is not None else "--",
                f"{wind_speed_kmh:.1f} {wind_dir or ''}".strip()
                if wind_speed_kmh is not None
                else "--",
            )
        )

    conn.commit()

    if rows_written == 0:
        msg = "Keine Messwerte gespeichert. " + " | ".join(warnings)
        print(f"[ERROR] {msg}")
        log_ingest_run(conn, started_at_utc, JOB_NAME, "error", 0, msg)
        conn.close()
        return 1

    status = "partial" if warnings else "ok"
    message = "; ".join(warnings) if warnings else f"{rows_written} Stationen aktualisiert"
    log_ingest_run(conn, started_at_utc, JOB_NAME, status, rows_written, message)

    total_obs = conn.execute("SELECT COUNT(*) FROM observations").fetchone()[0]
    total_stations = conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0]
    conn.close()

    print("\n=== Messdaten-Ingest abgeschlossen ===")
    print(f"Datenbank : {db_path.relative_to(PROJECT_ROOT)}")
    print(f"Status    : {status.upper()} ({rows_written}/{len(target_stations)} Stationen)")
    print(f"Bestand   : {total_stations} Stationen | {total_obs} Messzeilen gesamt\n")
    print(f"{'Code':<9} {'Station':<28} {'Lokalzeit':<20} {'T (°C)':>7} {'LF':>6} {'N (mm)':>7} {'Wind':>10}")
    print("-" * 92)
    for row in summary_rows:
        print(f"{row[0]:<9} {row[1]:<28} {row[2]:<20} {row[3]:>7} {row[4]:>6} {row[5]:>7} {row[6]:>10}")
    print()

    return 0


if __name__ == "__main__":
    raise SystemExit(run_ingest())
