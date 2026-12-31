"""Zentraler Update-Orchestrator für das Sterzing & Rosskopf Wetter-System.

Läuft identisch:
- lokal (Windows/Linux/macOS),
- in GitHub Actions (Cron alle 3 h inkl. Release-Asset-Packen/Entpacken),
- und später 1:1 auf einer Synology NAS (Docker oder Aufgabenplaner).

Verwendung:
    python scripts/run_update.py              # Messdaten + Modelle + ML + Export + Bereinigung
    python scripts/run_update.py --unpack-gz  # Entpackt data/weather_archive.sqlite.gz -> .sqlite
    python scripts/run_update.py --pack-gz    # Sichert & komprimiert .sqlite -> .sqlite.gz
"""

from __future__ import annotations

import argparse
import gzip
import shutil
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Erlaubt sowohl `python scripts/run_update.py`
# als auch `python -m scripts.run_update`.
SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from scripts import ingest_models, ingest_observations, ml_pipeline
from scripts.db import connect_db, get_db_path, init_db, load_config


def _get_paths() -> tuple[Path, Path]:
    config = load_config()
    db_path = get_db_path(config)
    asset_name = str(config["storage"]["release_asset_name"])
    gz_path = db_path.parent / asset_name
    return db_path, gz_path


def _check_integrity(db_path: Path) -> bool:
    conn = sqlite3.connect(str(db_path), timeout=30)
    try:
        row = conn.execute("PRAGMA integrity_check;").fetchone()
        return bool(row and str(row[0]).lower() == "ok")
    finally:
        conn.close()


def unpack_gz(db_path: Path, gz_path: Path) -> int:
    """Entpackt das rollende Release-Archiv atomar und prüft die SQLite-Integrität."""
    if not gz_path.exists():
        print(
            "[INFO] Kein Release-Archiv vorhanden (erster Lauf) – "
            "neue SQLite-Datenbank wird angelegt."
        )
        return 0

    tmp_path = db_path.with_suffix(".sqlite.tmp")
    db_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with gzip.open(gz_path, "rb") as src, tmp_path.open("wb") as dst:
            shutil.copyfileobj(src, dst)

        if not _check_integrity(tmp_path):
            raise RuntimeError("PRAGMA integrity_check fehlgeschlagen.")

        tmp_path.replace(db_path)

        conn = connect_db(db_path)
        init_db(conn)
        stations_cnt = conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0]
        obs_cnt = conn.execute("SELECT COUNT(*) FROM observations").fetchone()[0]
        fc_cnt = conn.execute("SELECT COUNT(*) FROM model_forecasts").fetchone()[0]
        conn.close()

        gz_kb = gz_path.stat().st_size / 1024.0
        db_kb = db_path.stat().st_size / 1024.0
        print(
            f"[OK] Archiv entpackt ({gz_kb:.1f} KB -> {db_kb:.1f} KB): "
            f"{stations_cnt} Stationen | {obs_cnt} Messzeilen | {fc_cnt} Prognosezeilen"
        )
        return 0
    except Exception as exc:
        if tmp_path.exists():
            tmp_path.unlink()
        print(
            f"[WARN] Archiv beschädigt ({exc}) – "
            "starte fehlertolerant mit neuer Datenbank."
        )
        return 0


def pack_gz(db_path: Path, gz_path: Path) -> int:
    """Erstellt einen sauberen SQLite-Snapshot per Backup-API und komprimiert ihn als .gz."""
    if not db_path.exists():
        print(f"[ERROR] SQLite-Datenbank nicht gefunden: {db_path}")
        return 1

    if not _check_integrity(db_path):
        print(f"[ERROR] SQLite-Integritätsprüfung fehlgeschlagen: {db_path}")
        return 1

    snap_path = db_path.with_suffix(".sqlite.snap")
    if snap_path.exists():
        snap_path.unlink()

    src_conn = sqlite3.connect(str(db_path), timeout=30)
    dst_conn = sqlite3.connect(str(snap_path), timeout=30)
    try:
        src_conn.backup(dst_conn)
        dst_conn.execute("PRAGMA journal_mode = DELETE;")
        dst_conn.commit()
    finally:
        dst_conn.close()
        src_conn.close()

    try:
        with snap_path.open("rb") as src, gzip.open(gz_path, "wb", compresslevel=6) as dst:
            shutil.copyfileobj(src, dst)
        db_kb = snap_path.stat().st_size / 1024.0
        gz_kb = gz_path.stat().st_size / 1024.0
        ratio = (1.0 - gz_kb / db_kb) * 100.0 if db_kb > 0 else 0.0
        print(
            f"[OK] Archiv gepackt: {gz_path.relative_to(PROJECT_ROOT)} "
            f"({db_kb:.1f} KB -> {gz_kb:.1f} KB, -{ratio:.1f}%)"
        )
        return 0
    finally:
        if snap_path.exists():
            snap_path.unlink()


def prune_retention(db_path: Path) -> None:
    """Hält das rollende SQLite-Archiv dauerhaft schlank (Messwerte bleiben immer erhalten)."""
    now_utc = datetime.now(timezone.utc)
    cutoff_14d = (now_utc - timedelta(days=14)).strftime("%Y-%m-%dT%H:%M:%SZ")
    cutoff_180d = (now_utc - timedelta(days=180)).strftime("%Y-%m-%dT%H:%M:%SZ")

    conn = connect_db(db_path)
    init_db(conn)
    deleted_rosskopf = conn.execute(
        "DELETE FROM model_forecasts WHERE location_id = 'rosskopf' AND run_time_utc < ?",
        (cutoff_14d,),
    ).rowcount
    deleted_sterzing_long = conn.execute(
        """
        DELETE FROM model_forecasts
        WHERE location_id = 'sterzing' AND lead_hours > 48 AND run_time_utc < ?
        """,
        (cutoff_14d,),
    ).rowcount
    deleted_sterzing_old = conn.execute(
        "DELETE FROM model_forecasts WHERE location_id = 'sterzing' AND run_time_utc < ?",
        (cutoff_180d,),
    ).rowcount
    conn.commit()
    conn.execute("PRAGMA optimize;")
    check = conn.execute("PRAGMA integrity_check;").fetchone()
    conn.close()

    if not check or str(check[0]).lower() != "ok":
        raise RuntimeError(f"SQLite-Integritätsprüfung nach Bereinigung fehlgeschlagen: {check}")

    total_deleted = (deleted_rosskopf or 0) + (deleted_sterzing_long or 0) + (deleted_sterzing_old or 0)
    print(
        f"[OK] Retention-Bereinigung: {total_deleted} alte Prognosezeilen entfernt "
        "(alle Messwerte von 37100MS & Referenzstationen bleiben erhalten)."
    )


def run_full_pipeline(db_path: Path) -> int:
    print("=== [1/4] Messdaten abrufen (Südtirol Open Data) ===")
    obs_rc = ingest_observations.run_ingest()
    if obs_rc != 0:
        print("[WARN] Messdaten-Abruf fehlgeschlagen – fahre mit Modell-Update fort.")

    print("=== [2/4] Wettermodelle abrufen (Sterzing & Rosskopf) ===")
    mod_rc = ingest_models.run_ingest()
    if mod_rc != 0:
        has_forecasts = False
        if db_path.exists():
            conn = connect_db(db_path)
            init_db(conn)
            has_forecasts = (
                conn.execute("SELECT COUNT(*) FROM model_forecasts").fetchone()[0] > 0
            )
            conn.close()
        if not has_forecasts:
            print("[ERROR] Modell-Abruf fehlgeschlagen und keine Alt-Prognosen vorhanden.")
            return 1
        print("[WARN] Modell-Abruf fehlgeschlagen – nutze gespeicherte Alt-Prognosen.")

    print("=== [3/4] ML-Pipeline & forecast.json-Export ===")
    ml_rc = ml_pipeline.run_pipeline()
    if ml_rc != 0:
        print("[ERROR] ML-Pipeline fehlgeschlagen.")
        return 1

    print("=== [4/4] Datenbank-Bereinigung & Integritätsprüfung ===")
    prune_retention(db_path)

    print("\n=== Gesamt-Update erfolgreich abgeschlossen ===")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Orchestrator für das Sterzing & Rosskopf Wetter-System"
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--unpack-gz",
        action="store_true",
        help="Entpackt das rollende Release-Archiv data/weather_archive.sqlite.gz",
    )
    group.add_argument(
        "--pack-gz",
        action="store_true",
        help="Erstellt einen Snapshot und packt data/weather_archive.sqlite.gz",
    )
    args = parser.parse_args()

    db_path, gz_path = _get_paths()
    if args.unpack_gz:
        return unpack_gz(db_path, gz_path)
    if args.pack_gz:
        return pack_gz(db_path, gz_path)
    return run_full_pipeline(db_path)


if __name__ == "__main__":
    raise SystemExit(main())
