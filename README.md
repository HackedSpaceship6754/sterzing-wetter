Sterzing & Rosskopf Wetter-System (ML + WebApp)

Automatisiertes 0-€-Wettervorhersage-System mit eigener, mobilfreundlicher PWA-WebApp (GitHub Pages) – konzipiert mit ausschließlich relativen Pfaden, damit es ohne Code-Neuschrieb auf eine Synology NAS (Docker oder Aufgabenplaner + Web Station) umziehen kann.

Standorte & Leitplanken
Sterzing Stadt (37100MS, 939 m – Hauptziel):
0–48 h: ML-korrigierte Vorhersage (Beta-Start auf Proxy-Historie, laufender Übergang auf echte Messwert-Paare mit sichtbarem BETA-Label, MAE/RMSE-Vergleich gegen Rohmodell-Baseline und automatischem Fallback).
Tag 3–7: Unkorrigierter Multi-Modell-Trend.
Rosskopf Bergstation (~1.860 m – Proxy, kein Fake-ML):
Strikt unkorrigierter Multi-Modell- und Höhenvergleich (ml_enabled: false).
Keine eigene amtliche Ziel-Wetterstation am Standort – kein ML-Training.
Referenzstationen (Südtirol Open Data):
Ridnaun (34500MS), Pflersch (31410MS), Pfitsch (33500MS), Ratschings (35205SF), Jaufenkamm (35100WS), optional Brenner/Nordseite (GeoSphere Austria).
Optionaler privater DIY-Sensor (Sonnenhang):
Standardmäßig deaktiviert (enabled: false), niemals als Zielwert für Sterzing.
Ordnerstruktur (Synology-ready, relative Pfade)
text
.github/workflows/
  update_weather.yml       # Cron alle 3 h + Release-Asset + Pages-Deploy
config/
  stations.json            # Standorte, Referenzstationen, Modelle, Speicherpfade
scripts/
  db.py                    # SQLite-Schema & Hilfsfunktionen
  ingest_observations.py   # Amtliche Messwerte (Südtirol Open Data / SIAG)
  model_providers.py       # Modulare Schnittstelle (Open-Meteo -> GRIB2-ready)
  ingest_models.py         # Multi-Modell-Abruf für Sterzing & Rosskopf
  ml_pipeline.py           # Feature-Engineering, LightGBM, Fallback & Export
  run_update.py            # 1-Befehl-Orchestrator + .gz Pack/Unpack + Retention
data/                      # Lokale SQLite-Datenbank (nicht im Git-Verlauf!)
docs/                      # Statische PWA-WebApp (GitHub Pages / Web Station)
  index.html
  app.js
  sw.js
  manifest.webmanifest
  icon.svg
  data/
    forecast.json          # Exportierte Vorhersage- & Statusdaten
Datenhaltung (GitHub-Retention)

Die SQLite-Datenbank (data/weather_archive.sqlite) wird nicht in den Git-Verlauf committet, sondern komprimiert als rollendes GitHub Release Asset gespeichert:

Release-Tag: data-latest
Datei: weather_archive.sqlite.gz
Umzug auf Synology NAS (1:1 ohne Code-Änderung)
Projektordner auf die Synology kopieren (z. B. /volume1/web/sterzing-wetter) und weather_archive.sqlite.gz aus dem GitHub Release data-latest in data/ ablegen, dann entpacken:
bash
python3 scripts/run_update.py --unpack-gz
Python-Abhängigkeiten installieren:
bash
pip3 install -r requirements.txt
Im Synology Aufgabenplaner alle 3 Stunden eine geplante Aufgabe anlegen:
bash
cd /volume1/web/sterzing-wetter && python3 scripts/run_update.py
In der Synology Web Station das Dokumenten-Stammverzeichnis (Document Root) auf den Unterordner docs/ zeigen lassen – fertig!
Sicherheitshinweis

Dieses Repository ist Public. Es dürfen niemals Passwörter, Tokens oder API-Keys im Code oder in Konfigurationsdateien gespeichert werden.

Projektphasen
 Phase 1: Public GitHub-Repo, Ordnerstruktur, config/stations.json, .gitignore, requirements.txt, README.md, Actions-Rechte & GitHub-Pages-Testseite
 Phase 2: SQLite-Schema & Messdaten-Ingest (37100MS + Referenzstationen)
 Phase 3: Multi-Modell-Abruf über Open-Meteo (Sterzing & Rosskopf 1.860 m)
 Phase 4: Feature-Engineering, ML-Pipeline, Baseline-Tracking, Fallback & forecast.json-Export
 Phase 5: GitHub Actions Workflow (Cron 3 h) inkl. Release-Asset-Handling (Node.js-24-ready)
 Phase 6: Finale mobile PWA-WebApp in docs/ & Anleitung für Custom Domain martinvolgger.it (Aruba DNS)
