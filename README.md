# Sterzing & Rosskopf Wetter-System (ML + WebApp)

Automatisiertes **0-€-Wettervorhersage-System** mit eigener, mobilfreundlicher WebApp (GitHub Pages) – konzipiert mit ausschließlich relativen Pfaden, damit es später ohne Code-Neuschrieb auf eine **Synology NAS** (Docker oder Aufgabenplaner + Web Station) umziehen kann.

## Standorte & Leitplanken

- **Sterzing Stadt (`37100MS`, 939 m – Hauptziel):**
  - **0–48 h:** ML-korrigierte Vorhersage (Beta-Start auf Proxy-Historie, laufender Übergang auf echte Messwert-Paare mit `BETA`-Label, MAE/RMSE-Vergleich und automatischem Fallback auf Rohmodelle).
  - **Tag 3–7:** Unkorrigierter Multi-Modell-Trend.
- **Rosskopf Bergstation (~1.860 m – Proxy, kein Fake-ML):**
  - Strikt unkorrigierter Multi-Modell- und Höhenvergleich (`ml_enabled: false`).
  - Keine eigene amtliche Ziel-Wetterstation am Standort – kein ML-Training.
- **Referenzstationen (Südtirol Open Data):**
  - Ridnaun (`34500MS`), Pflersch (`31410MS`), Pfitsch (`33500MS`), Ratschings (`35205SF`), Jaufenkamm (`35100WS`), optional Brenner/Nordseite (GeoSphere Austria).
- **Optionaler privater DIY-Sensor (Sonnenhang):**
  - Standardmäßig deaktiviert (`enabled: false`), niemals als Zielwert für Sterzing.

## Ordnerstruktur (Synology-ready, relative Pfade)

```text
config/
  stations.json          # Standorte, Referenzstationen, Speicherpfade
scripts/                 # Abruf-, ML- und Export-Skripte (ab Phase 2)
data/                    # Lokale SQLite-Datenbank (nicht im Git-Verlauf!)
docs/                    # Statische WebApp für GitHub Pages / Web Station
  index.html
  data/
    forecast.json        # Exportierte Vorhersage- & Statusdaten (ab Phase 4)
```

## Datenhaltung (GitHub-Retention)

Die SQLite-Datenbank (`data/weather_archive.sqlite`) wird **nicht** in den Git-Verlauf committet, sondern komprimiert als rollendes **GitHub Release Asset** gespeichert:
- Release-Tag: `data-latest`
- Datei: `weather_archive.sqlite.gz`

Dadurch bleibt das Repository dauerhaft schlank und lässt sich später 1:1 auf eine Synology NAS übernehmen.

## Sicherheitshinweis

Dieses Repository ist **Public**. Es dürfen **niemals** Passwörter, Tokens oder API-Keys im Code oder in Konfigurationsdateien gespeichert werden.

## Projektphasen

- [x] **Phase 1:** Public GitHub-Repo, Ordnerstruktur, `config/stations.json`, `.gitignore`, `requirements.txt`, `README.md`, Actions-Rechte & GitHub-Pages-Testseite
- [ ] **Phase 2:** SQLite-Schema & Messdaten-Ingest (`37100MS` + Referenzstationen)
- [ ] **Phase 3:** Multi-Modell-Abruf über Open-Meteo (Sterzing & Rosskopf 1.860 m)
- [ ] **Phase 4:** Feature-Engineering, ML-Pipeline, Baseline-Tracking, Fallback & `forecast.json`-Export
- [ ] **Phase 5:** GitHub Actions Workflow (Cron 3–6 h) inkl. Release-Asset-Handling
- [ ] **Phase 6:** Finale PWA-WebApp in `docs/` & Custom Domain `martinvolgger.it` (Aruba DNS)
