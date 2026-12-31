"""Modulare Wettermodell-Provider-Schnittstelle (Option C -> GRIB2-ready).

Trennt den Abruf von Vorhersagemodellen sauber von der SQLite-Speicherung,
der ML-Pipeline und der WebApp. So kann später gezielt ein GRIB2-Provider
(z. B. DWD ICON-D2 oder ECMWF) ergänzt werden, ohne nachgelagerte Module
umzuschreiben.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
USER_AGENT = "sterzing-wetter/0.3"
HOURLY_VARIABLES = (
    "temperature_2m",
    "precipitation",
    "snowfall",
    "wind_speed_10m",
    "wind_gusts_10m",
    "relative_humidity_2m",
    "cloud_cover",
    "freezing_level_height",
)


@dataclass(frozen=True)
class ForecastPoint:
    """Einheitlicher Vorhersage-Datenpunkt für alle Provider (JSON & künftig GRIB2)."""

    location_id: str
    model_name: str
    run_time_utc: str
    valid_time_utc: str
    lead_hours: int
    source_provider: str
    temp_c: float | None
    precip_mm: float | None
    wind_speed_kmh: float | None
    wind_gust_kmh: float | None
    rel_humidity_pct: float | None
    cloud_cover_pct: float | None
    freezing_level_m: float | None
    snowfall_cm: float | None


def _to_float(value: Any) -> float | None:
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _parse_utc_iso(ts: str) -> datetime:
    cleaned = ts.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1]
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _format_utc_iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class ForecastProvider(ABC):
    """Abstrakte Basis-Schnittstelle für alle Wettermodell-Quellen."""

    provider_name: str

    @abstractmethod
    def fetch_location(
        self,
        location_cfg: dict[str, Any],
        model_ids: list[str],
        forecast_days: int,
        run_time_utc: str,
    ) -> list[ForecastPoint]:
        """Ruft Vorhersagedaten für einen Standort und mehrere Modelle ab."""


class OpenMeteoProvider(ForecastProvider):
    """Kostenloser JSON-API-Provider über Open-Meteo (ohne API-Key)."""

    provider_name = "open_meteo"

    def __init__(
        self,
        base_url: str = OPEN_METEO_URL,
        retries: int = 3,
        timeout: int = 20,
    ) -> None:
        self.base_url = base_url
        self.retries = retries
        self.timeout = timeout

    def _request_json(self, url: str) -> dict[str, Any]:
        last_error: Exception | None = None
        for attempt in range(1, self.retries + 1):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=self.timeout) as response:
                    return json.loads(response.read().decode("utf-8"))
            except (
                urllib.error.URLError,
                TimeoutError,
                json.JSONDecodeError,
            ) as exc:
                last_error = exc
                if attempt < self.retries:
                    wait_seconds = 2 ** (attempt - 1)  # 1s, 2s
                    print(
                        f"[WARN] Open-Meteo-Abruf fehlgeschlagen (Versuch {attempt}/{self.retries}): "
                        f"{exc} – nächster Versuch in {wait_seconds}s ..."
                    )
                    time.sleep(wait_seconds)
        raise RuntimeError(
            f"Open-Meteo nach {self.retries} Versuchen nicht erreichbar: {last_error}"
        )

    def fetch_location(
        self,
        location_cfg: dict[str, Any],
        model_ids: list[str],
        forecast_days: int,
        run_time_utc: str,
    ) -> list[ForecastPoint]:
        if not model_ids:
            return []

        location_id = str(location_cfg["id"])
        params = {
            "latitude": location_cfg["lat"],
            "longitude": location_cfg["lon"],
            "elevation": location_cfg["elevation_m"],
            "hourly": ",".join(HOURLY_VARIABLES),
            "models": ",".join(model_ids),
            "forecast_days": forecast_days,
            "timezone": "UTC",
        }
        url = f"{self.base_url}?{urllib.parse.urlencode(params)}"
        payload = self._request_json(url)
        hourly = payload.get("hourly")
        if not isinstance(hourly, dict):
            raise ValueError(f"Unerwartete Open-Meteo-Antwort für '{location_id}': 'hourly' fehlt.")

        times = hourly.get("time") or []
        run_dt = _parse_utc_iso(run_time_utc)
        multi_model = len(model_ids) > 1
        points: list[ForecastPoint] = []

        def _series(var_name: str, model_id: str) -> list[Any]:
            key = f"{var_name}_{model_id}" if multi_model else var_name
            values = hourly.get(key)
            if values is None and multi_model:
                # Sicherheits-Fallback falls API ein Einzelmodell ohne Suffix liefert
                values = hourly.get(var_name)
            return values if isinstance(values, list) else []

        for model_id in model_ids:
            temp_arr = _series("temperature_2m", model_id)
            precip_arr = _series("precipitation", model_id)
            snow_arr = _series("snowfall", model_id)
            wind_arr = _series("wind_speed_10m", model_id)
            gust_arr = _series("wind_gusts_10m", model_id)
            rh_arr = _series("relative_humidity_2m", model_id)
            cloud_arr = _series("cloud_cover", model_id)
            freeze_arr = _series("freezing_level_height", model_id)

            for idx, raw_time in enumerate(times):
                valid_dt = _parse_utc_iso(str(raw_time))
                lead_hours = int((valid_dt - run_dt).total_seconds() // 3600)
                if lead_hours < 0:
                    continue

                def _val(arr: list[Any], i: int = idx) -> float | None:
                    return _to_float(arr[i]) if i < len(arr) else None

                temp_c = _val(temp_arr)
                precip_mm = _val(precip_arr)
                snowfall_cm = _val(snow_arr)
                wind_speed_kmh = _val(wind_arr)
                wind_gust_kmh = _val(gust_arr)
                rel_humidity_pct = _val(rh_arr)
                cloud_cover_pct = _val(cloud_arr)
                freezing_level_m = _val(freeze_arr)

                # Leere Randstunden (z. B. nach dem Horizont von ICON-CH1 / ICON-D2) überspringen.
                if all(
                    v is None
                    for v in (
                        temp_c,
                        precip_mm,
                        snowfall_cm,
                        wind_speed_kmh,
                        wind_gust_kmh,
                        rel_humidity_pct,
                        cloud_cover_pct,
                        freezing_level_m,
                    )
                ):
                    continue

                points.append(
                    ForecastPoint(
                        location_id=location_id,
                        model_name=model_id,
                        run_time_utc=_format_utc_iso(run_dt),
                        valid_time_utc=_format_utc_iso(valid_dt),
                        lead_hours=lead_hours,
                        source_provider=self.provider_name,
                        temp_c=temp_c,
                        precip_mm=precip_mm,
                        wind_speed_kmh=wind_speed_kmh,
                        wind_gust_kmh=wind_gust_kmh,
                        rel_humidity_pct=rel_humidity_pct,
                        cloud_cover_pct=cloud_cover_pct,
                        freezing_level_m=freezing_level_m,
                        snowfall_cm=snowfall_cm,
                    )
                )

        return points


class Grib2Provider(ForecastProvider):
    """Vorbereitete Erweiterungsschnittstelle für direkte GRIB2-Feeds (z. B. DWD / ECMWF).

    Wird erst aktiviert, wenn gezielt eigene GRIB2-Dateien eingebunden werden sollen.
    Muss dann lediglich `ForecastPoint`-Objekte mit identischem Schema liefern.
    """

    provider_name = "grib2"

    def fetch_location(
        self,
        location_cfg: dict[str, Any],
        model_ids: list[str],
        forecast_days: int,
        run_time_utc: str,
    ) -> list[ForecastPoint]:
        raise NotImplementedError(
            "GRIB2-Provider ist als optionale Erweiterung vorbereitet und noch nicht aktiviert."
        )


def get_provider(provider_name: str) -> ForecastProvider:
    """Factory-Funktion zur Auswahl des konfigurierten Modell-Providers."""
    normalized = provider_name.strip().lower()
    if normalized == "open_meteo":
        return OpenMeteoProvider()
    if normalized == "grib2":
        return Grib2Provider()
    raise ValueError(f"Unbekannter Modell-Provider: '{provider_name}'")
