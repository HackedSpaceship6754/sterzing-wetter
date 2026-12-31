"""SQLite-Hilfsmodul für das Sterzing & Rosskopf Wetter-System.

Verwendet ausschließlich Python-Standardbibliotheken und relative Pfade,
damit das System identisch lokal (Windows), in GitHub Actions (Linux)
und später auf einer Synology NAS läuft.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parent.parent


def utc_now_iso() -> str:
    """Gibt den aktuellen UTC-Zeitstempel als ISO-8601-String (Z) zurück."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_config(config_rel_path: str = "config/stations.json") -> dict[str, Any]:
    """Lädt die Stations- und Pfadkonfiguration relativ zum Projektordner."""
    config_path = PROJECT_ROOT / config_rel_path
    with config_path.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def get_db_path(config: dict[str, Any]) -> Path:
    """Löst den relativen SQLite-Pfad auf und legt bei Bedarf den Ordner an."""
    rel_path = config["storage"]["sqlite_path"]
    db_path = PROJECT_ROOT / rel_path
    db_path.parent.mkdir(parents=True, exist_ok=True)
    return db_path


def connect_db(db_path: Path) -> sqlite3.Connection:
    """Öffnet die SQLite-Datenbank als einzelne, sauber packbare Datei."""
    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.row_factory = sqlite3.Row
    # DELETE hält alle Daten in einer einzigen .sqlite-Datei (kein -wal-Verlust
    # beim Packen nach weather_archive.sqlite.gz für das GitHub Release Asset).
    conn.execute("PRAGMA journal_mode = DELETE;")
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def init_db(conn: sqlite3.Connection) -> None:
    """Erstellt alle benötigten Tabellen und Indizes idempotent."""
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS stations (
            station_code TEXT PRIMARY KEY,
            station_id TEXT NOT NULL,
            name TEXT NOT NULL,
            source TEXT NOT NULL,
            role TEXT NOT NULL,
            lat REAL,
            lon REAL,
            elevation_m REAL,
            ml_enabled INTEGER NOT NULL DEFAULT 0,
            updated_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS observations (
            station_code TEXT NOT NULL,
            observed_at_utc TEXT NOT NULL,
            observed_at_local TEXT NOT NULL,
            source TEXT NOT NULL,
            temp_c REAL,
            rel_humidity_pct REAL,
            pressure_hpa REAL,
            precip_mm REAL,
            wind_speed_kmh REAL,
            wind_gust_kmh REAL,
            wind_dir TEXT,
            snow_depth_cm REAL,
            global_rad_wm2 REAL,
            sunshine_str TEXT,
            ingested_at_utc TEXT NOT NULL,
            PRIMARY KEY (station_code, observed_at_utc)
        );

        CREATE INDEX IF NOT EXISTS idx_observations_time
            ON observations (observed_at_utc);

        CREATE TABLE IF NOT EXISTS model_forecasts (
            location_id TEXT NOT NULL,
            model_name TEXT NOT NULL,
            run_time_utc TEXT NOT NULL,
            valid_time_utc TEXT NOT NULL,
            lead_hours INTEGER NOT NULL,
            source_provider TEXT NOT NULL,
            temp_c REAL,
            precip_mm REAL,
            wind_speed_kmh REAL,
            wind_gust_kmh REAL,
            rel_humidity_pct REAL,
            cloud_cover_pct REAL,
            freezing_level_m REAL,
            snowfall_cm REAL,
            ingested_at_utc TEXT NOT NULL,
            PRIMARY KEY (location_id, model_name, run_time_utc, valid_time_utc)
        );

        CREATE INDEX IF NOT EXISTS idx_forecasts_valid
            ON model_forecasts (location_id, valid_time_utc);

        CREATE TABLE IF NOT EXISTS ingest_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            started_at_utc TEXT NOT NULL,
            finished_at_utc TEXT NOT NULL,
            job_name TEXT NOT NULL,
            status TEXT NOT NULL,
            rows_written INTEGER NOT NULL DEFAULT 0,
            message TEXT
        );
        """
    )
    conn.commit()


def log_ingest_run(
    conn: sqlite3.Connection,
    started_at_utc: str,
    job_name: str,
    status: str,
    rows_written: int,
    message: str = "",
) -> None:
    """Protokolliert einen Ingest-Lauf in der Tabelle ingest_runs."""
    conn.execute(
        """
        INSERT INTO ingest_runs (
            started_at_utc,
            finished_at_utc,
            job_name,
            status,
            rows_written,
            message
        )
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (started_at_utc, utc_now_iso(), job_name, status, rows_written, message),
    )
    conn.commit()
