const DATA_URL = "./data/forecast.json";

const VAR_LABELS = {
  temp_c: "Temperatur (°C)",
  wind_speed_kmh: "Wind (km/h)",
  precip_mm: "Niederschlag (mm/h)",
};

const WEEKDAYS_DE = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];

let currentData = null;
let showSterzingModels = false;
let showRosskopfModels = true;

// ---------------------------------------------------------------------------
// Formatierungs- und DOM-Helfer (XSS-sicher durch explizite Textknoten/Escape)
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtNum(value, digits = 1, unit = "") {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "--";
  }
  const num = Number(value).toLocaleString("de-DE", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return unit ? `${num} ${unit}` : num;
}

function fmtInt(value, unit = "") {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "--";
  }
  const num = Math.round(Number(value)).toLocaleString("de-DE");
  return unit ? `${num} ${unit}` : num;
}

function fmtSigned(value, digits = 1, unit = "") {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "--";
  }
  const n = Number(value);
  const sign = n > 0 ? "+" : "";
  return `${sign}${fmtNum(n, digits, unit)}`;
}

function fmtDateTimeLocal(isoLocal) {
  if (!isoLocal || typeof isoLocal !== "string") return "--";
  const [datePart, timePart] = isoLocal.split("T");
  if (!datePart) return isoLocal;
  const [y, m, d] = datePart.split("-");
  const hm = timePart ? timePart.slice(0, 5) : "";
  return hm ? `${d}.${m}.${y}, ${hm} Uhr` : `${d}.${m}.${y}`;
}

function fmtHourShort(isoLocal) {
  if (!isoLocal || typeof isoLocal !== "string") return "--";
  const [datePart, timePart] = isoLocal.split("T");
  const d = datePart ? datePart.slice(8, 10) : "";
  const m = datePart ? datePart.slice(5, 7) : "";
  const hm = timePart ? timePart.slice(0, 5) : "";
  return `${d}.${m}. ${hm}`;
}

function fmtDayLabel(dateIso) {
  if (!dateIso) return "--";
  const [y, m, d] = dateIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const wd = WEEKDAYS_DE[dt.getUTCDay()];
  return `${wd}, ${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}.`;
}

function shortModelLabel(label) {
  return String(label || "")
    .replace(" (2.2 km)", "")
    .replace(" (1 km)", "")
    .replace(" (1.5 km)", "")
    .replace(" (7 km)", "")
    .replace(" (AI)", " AI");
}

function kpiCard(label, value, detail = "", extraValueClass = "") {
  return `
    <div class="kpi">
      <div class="kpi-label">${esc(label)}</div>
      <div class="kpi-value ${esc(extraValueClass)}">${esc(value)}</div>
      ${detail ? `<div class="kpi-detail">${esc(detail)}</div>` : ""}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Responsives SVG-Verlaufsdiagramm (0–48 h)
// ---------------------------------------------------------------------------

function buildHourlySvg(hourly, options) {
  const {
    ariaLabel,
    primaryLabel,
    primaryColor,
    medianKey = null,
    precipColor,
  } = options;

  const valid = (hourly || []).filter(
    (h) => h.temp_c !== null && h.temp_c !== undefined
  );
  if (valid.length < 2) {
    return `<p class="sub-muted">Zu wenige Stundenwerte für ein Diagramm vorhanden.</p>`;
  }

  const W = 760;
  const H = 250;
  const pad = { top: 20, right: 44, bottom: 34, left: 44 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const allTemps = [];
  let maxPrecip = 0.5;
  for (const h of valid) {
    if (h.temp_c != null) allTemps.push(Number(h.temp_c));
    if (h.temp_min_c != null) allTemps.push(Number(h.temp_min_c));
    if (h.temp_max_c != null) allTemps.push(Number(h.temp_max_c));
    if (medianKey && h[medianKey] != null) allTemps.push(Number(h[medianKey]));
    const p = Number(h.precip_mm ?? 0);
    if (p > maxPrecip) maxPrecip = p;
  }

  let tMin = Math.floor(Math.min(...allTemps, 0) - 1);
  let tMax = Math.ceil(Math.max(...allTemps, 1) + 1);
  if (tMax - tMin < 4) {
    tMax = tMin + 4;
  }
  const pScaleMax = Math.max(2, Math.ceil(maxPrecip * 1.3));

  const xAt = (i) => pad.left + (i / (valid.length - 1)) * innerW;
  const yTemp = (t) => pad.top + ((tMax - t) / (tMax - tMin)) * innerH;
  const yPrecip = (p) => pad.top + innerH - (p / pScaleMax) * (innerH * 0.45);

  // Horizontale Temperatur-Hilfslinien
  const step = tMax - tMin > 16 ? 5 : 2;
  const gridLines = [];
  const startTick = Math.ceil(tMin / step) * step;
  for (let t = startTick; t <= tMax; t += step) {
    const y = yTemp(t);
    const isZero = t === 0;
    gridLines.push(`
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}"
            stroke="currentColor" stroke-opacity="${isZero ? "0.45" : "0.14"}"
            stroke-width="${isZero ? "1.3" : "1"}" ${isZero ? 'stroke-dasharray="5 4"' : ""} />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end"
            font-size="11" fill="currentColor" opacity="0.72">${t}°</text>
    `);
  }

  // Rechte Y-Achse (Niederschlag)
  const precipAxis = `
    <text x="${W - pad.right + 7}" y="${(pad.top + innerH + 4).toFixed(1)}" font-size="10" fill="var(--rain)">0</text>
    <text x="${W - pad.right + 7}" y="${(yPrecip(pScaleMax) + 4).toFixed(1)}" font-size="10" fill="var(--rain)">${pScaleMax}mm</text>
  `;

  // X-Achsen-Labels alle 6 Stunden
  const xLabels = [];
  for (let i = 0; i < valid.length; i += 6) {
    const x = xAt(i);
    const label = fmtHourShort(valid[i].time_local);
    xLabels.push(`
      <line x1="${x.toFixed(1)}" y1="${pad.top + innerH}" x2="${x.toFixed(1)}" y2="${pad.top + innerH + 5}"
            stroke="currentColor" stroke-opacity="0.3" />
      <text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle"
            font-size="10.5" fill="currentColor" opacity="0.75">${esc(label)}</text>
    `);
  }

  // Niederschlag-Balken
  const barW = Math.max(3, (innerW / valid.length) * 0.62);
  const bars = valid
    .map((h, i) => {
      const p = Number(h.precip_mm ?? 0);
      if (p <= 0) return "";
      const y = yPrecip(p);
      const bh = pad.top + innerH - y;
      return `<rect x="${(xAt(i) - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${precipColor}" opacity="0.58">
        <title>${esc(fmtHourShort(h.time_local))}: ${esc(fmtNum(p, 1, "mm"))}</title>
      </rect>`;
    })
    .join("");

  // Modellspanne-Fläche (min–max)
  const upperPts = valid.map((h, i) => `${xAt(i).toFixed(1)},${yTemp(Number(h.temp_max_c ?? h.temp_c)).toFixed(1)}`);
  const lowerPts = [...valid]
    .reverse()
    .map((h, revI) => {
      const i = valid.length - 1 - revI;
      return `${xAt(i).toFixed(1)},${yTemp(Number(h.temp_min_c ?? h.temp_c)).toFixed(1)}`;
    });
  const bandPath = `M ${upperPts.join(" L ")} L ${lowerPts.join(" L ")} Z`;

  // Optionale Rohmodell-Median-Linie
  let medianPolyline = "";
  if (medianKey) {
    const medPts = valid
      .filter((h) => h[medianKey] != null)
      .map((h) => {
        const i = valid.indexOf(h);
        return `${xAt(i).toFixed(1)},${yTemp(Number(h[medianKey])).toFixed(1)}`;
      })
      .join(" ");
    if (medPts) {
      medianPolyline = `<polyline points="${medPts}" fill="none" stroke="currentColor" stroke-opacity="0.55" stroke-width="1.8" stroke-dasharray="5 4" />`;
    }
  }

  // Hauptkurve
  const mainPts = valid
    .map((h, i) => `${xAt(i).toFixed(1)},${yTemp(Number(h.temp_c)).toFixed(1)}`)
    .join(" ");

  return `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">
      ${gridLines.join("")}
      ${precipAxis}
      ${bars}
      <path d="${bandPath}" fill="var(--band)" />
      ${medianPolyline}
      <polyline points="${mainPts}" fill="none" stroke="${primaryColor}" stroke-width="2.7" stroke-linejoin="round" stroke-linecap="round">
        <title>${esc(primaryLabel)}</title>
      </polyline>
      ${xLabels.join("")}
    </svg>
  `;
}

// ---------------------------------------------------------------------------
// Sterzing View (ML 0–48 h + Tag 3–7 Trend)
// ---------------------------------------------------------------------------

function renderSterzing(data) {
  const status = data.status || {};
  const st = data.locations.sterzing;
  const modelsMeta = data.models_meta || [];

  // Status-Banner (BETA / LIVE / FALLBACK)
  const bannerEl = document.getElementById("sterzing-status-banner");
  const liveCount = status.live_pairs_count ?? 0;
  const liveReq = status.live_pairs_required ?? 120;

  if (status.fallback_active || status.ml_mode === "fallback") {
    bannerEl.innerHTML = `
      <div class="banner banner-danger" role="alert">
        <div class="banner-title">
          <span>Automatisches Fallback aktiv &ndash; Rohmodell-Median</span>
          <span class="pill pill-fallback">FALLBACK</span>
        </div>
        <p>${esc(status.fallback_reason || "Mindestens eine Zielvariable nutzt vorsorglich den Rohmodell-Median, bis die Validierung wieder stabil ist.")}</p>
      </div>
    `;
  } else if (status.beta_badge || status.ml_mode === "beta") {
    bannerEl.innerHTML = `
      <div class="banner banner-warn" role="note">
        <div class="banner-title">
          <span>ML-Kaltstart auf Proxy-Historie aktiv</span>
          <span class="pill pill-beta">BETA &middot; ${esc(liveCount)} / ${esc(liveReq)} Live-Paare</span>
        </div>
        <p>
          Bis genügend echte Vorhersage-vs.-Messwert-Paare für <strong>Sterzing 37100MS</strong> gesammelt sind
          (${esc(liveCount)} von ${esc(liveReq)}), läuft LightGBM im transparenten BETA-Modus. Danach erfolgt die
          automatische Umstellung auf Live-Training.
        </p>
      </div>
    `;
  } else {
    bannerEl.innerHTML = `
      <div class="banner banner-ok" role="note">
        <div class="banner-title">
          <span>Live-ML auf Station 37100MS aktiv</span>
          <span class="pill pill-live">LIVE &middot; ${esc(liveCount)} Paare</span>
        </div>
        <p>Die 0&ndash;48-h-Korrektur trainiert direkt auf verifizierten Messwerten der amtlichen Talstation Sterzing.</p>
      </div>
    `;
  }

  // Aktuelle Messung 37100MS
  const obs = st.latest_observation;
  const obsTimeLine = document.getElementById("obs-time-line");
  const obsKpis = document.getElementById("sterzing-obs-kpis");
  if (obs) {
    obsTimeLine.textContent = `Südtirol Open Data (SIAG) · Stand: ${fmtDateTimeLocal(obs.observed_at_local)}`;
    obsKpis.innerHTML = [
      kpiCard("Temperatur", fmtNum(obs.temp_c, 1, "°C"), "Talboden 939 m"),
      kpiCard("Luftfeuchte", fmtInt(obs.rel_humidity_pct, "%"), obs.pressure_hpa != null ? `Luftdruck ${fmtNum(obs.pressure_hpa, 1, "hPa")}` : ""),
      kpiCard("Niederschlag", fmtNum(obs.precip_mm, 1, "mm"), obs.global_rad_wm2 != null ? `Strahlung ${fmtInt(obs.global_rad_wm2, "W/m²")}` : ""),
      kpiCard(
        "Wind / Böen",
        fmtNum(obs.wind_speed_kmh, 1, "km/h"),
        `${obs.wind_dir || "--"}${obs.wind_gust_kmh != null ? ` · Böen ${fmtNum(obs.wind_gust_kmh, 1, "km/h")}` : ""}`
      ),
    ].join("");
  } else {
    obsTimeLine.textContent = "Noch keine aktuelle Messung in forecast.json enthalten.";
    obsKpis.innerHTML = kpiCard("Temperatur", "--", "Keine Messung");
  }

  // 48h KPIs + Diagramm
  const h48 = st.hourly_48h || [];
  const temps = h48.map((h) => h.temp_c).filter((v) => v != null).map(Number);
  const precips = h48.map((h) => h.precip_mm).filter((v) => v != null).map(Number);
  const winds = h48.map((h) => h.wind_speed_kmh).filter((v) => v != null).map(Number);
  const gusts = h48.map((h) => h.wind_gust_kmh).filter((v) => v != null).map(Number);
  const snowlines = h48.map((h) => h.snowline_m).filter((v) => v != null).map(Number);

  const stModeLabel =
    status.ml_mode === "live"
      ? "ML-LIVE"
      : status.ml_mode === "beta"
      ? "ML-BETA"
      : "Fallback (Rohmodelle)";
  document.getElementById("st-48h-sub").textContent = `Aktiver Modus: ${stModeLabel} vs. unkorrigierte Rohmodell-Spanne`;

  document.getElementById("sterzing-48h-kpis").innerHTML = [
    kpiCard(
      "Min / Max (48 h)",
      temps.length ? `${fmtNum(Math.min(...temps), 1)}° / ${fmtNum(Math.max(...temps), 1)}°` : "--",
      "ML-korrigierter Verlauf"
    ),
    kpiCard(
      "Niederschlag (48 h)",
      fmtNum(precips.reduce((a, b) => a + b, 0), 1, "mm"),
      "Summe über 48 Stunden"
    ),
    kpiCard(
      "Schneefallgrenze",
      snowlines.length ? `${fmtInt(Math.min(...snowlines))}–${fmtInt(Math.max(...snowlines))} m` : "--",
      "Geschätzt aus 0-°C-Grenze",
      "kpi-snow"
    ),
    kpiCard(
      "Max. Wind / Böen",
      winds.length ? fmtNum(Math.max(...winds), 1, "km/h") : "--",
      gusts.length ? `Böen bis ${fmtNum(Math.max(...gusts), 1, "km/h")}` : ""
    ),
  ].join("");

  document.getElementById("sterzing-chart").innerHTML = buildHourlySvg(h48, {
    ariaLabel: "48-Stunden-Temperatur- und Niederschlagsverlauf für Sterzing Stadt",
    primaryLabel: `Sterzing ${stModeLabel}`,
    primaryColor: "var(--accent)",
    medianKey: "temp_raw_median_c",
    precipColor: "var(--rain)",
  });

  document.getElementById("sterzing-chart-legend").innerHTML = `
    <span class="legend-item"><span class="swatch" style="background: var(--accent);"></span>${esc(stModeLabel)} Temperatur</span>
    <span class="legend-item"><span class="swatch" style="border-top: 2px dashed currentColor; opacity: 0.65;"></span>Rohmodell-Median</span>
    <span class="legend-item"><span class="swatch swatch-band"></span>Spanne aller 6 Rohmodelle</span>
    <span class="legend-item"><span class="swatch" style="background: var(--rain); opacity: 0.7;"></span>Niederschlag (mm/h)</span>
  `;

  // Stündliche Tabelle
  renderSterzingHourlyTable(h48, modelsMeta);

  // 7-Tage-Ausblick
  const days = st.daily_7d || [];
  document.getElementById("sterzing-daily").innerHTML = days
    .map((day) => {
      const isLive = day.mode === "ml_live";
      const isBeta = day.mode === "ml_beta";
      const badgeClass = isLive ? "day-badge-live" : isBeta ? "day-badge-ml" : "";
      const badgeText = isLive
        ? "ML-LIVE"
        : isBeta
        ? "ML-BETA"
        : day.mode === "fallback_raw"
        ? "Fallback"
        : "Rohmodell-Trend";
      const sLine =
        day.snowline_min_m != null && day.snowline_max_m != null
          ? `${fmtInt(day.snowline_min_m)}–${fmtInt(day.snowline_max_m)} m`
          : "--";
      return `
        <article class="day-card">
          <div class="day-head">
            <span class="day-name">${esc(fmtDayLabel(day.date))}</span>
            <span class="day-badge ${badgeClass}">${esc(badgeText)}</span>
          </div>
          <div class="day-temp">${esc(fmtNum(day.temp_min_c, 1))}° / ${esc(fmtNum(day.temp_max_c, 1))}°</div>
          <div class="sub-muted">Modellspanne: ${esc(fmtNum(day.spread_min_c, 1))}° bis ${esc(fmtNum(day.spread_max_c, 1))}°</div>
          <div class="day-meta">
            <span>N: ${esc(fmtNum(day.precip_sum_mm, 1, "mm"))}</span>
            ${day.snowfall_sum_cm > 0 ? `<span>Schnee: ${esc(fmtNum(day.snowfall_sum_cm, 1, "cm"))}</span>` : ""}
            <span>SFG: ${esc(sLine)}</span>
            <span>Wind max: ${esc(fmtNum(day.wind_max_kmh, 0, "km/h"))}</span>
          </div>
        </article>
      `;
    })
    .join("");

  // ML-Metriken-Tabelle (MAE / RMSE vs Baseline)
  const metrics = status.metrics || {};
  const sourceText =
    status.evaluation_source === "live_37100MS"
      ? "Validierung: Echte Messwerte 37100MS"
      : status.evaluation_source === "proxy_validation"
      ? "Validierung: Proxy-Historie (BETA – noch keine 120 Live-Paare)"
      : `Quelle: ${status.evaluation_source || "--"}`;
  document.getElementById("ml-metrics-sub").textContent = sourceText;

  const metricRows = Object.keys(VAR_LABELS)
    .map((key) => {
      const m = metrics[key];
      if (!m) return "";
      const fbBadge = m.fallback_active
        ? `<span class="pill pill-fallback">JA</span>`
        : `<span class="pill pill-live">nein</span>`;
      return `
        <tr>
          <th scope="row">${esc(VAR_LABELS[key])}</th>
          <td>${esc(fmtNum(m.ml_mae, 3))}</td>
          <td>${esc(fmtNum(m.baseline_mae, 3))}</td>
          <td>${esc(fmtNum(m.ml_rmse, 3))}</td>
          <td>${esc(fmtNum(m.baseline_rmse, 3))}</td>
          <td>${esc(fmtSigned(m.skill_pct, 1, "%"))}</td>
          <td>${fbBadge}</td>
        </tr>
      `;
    })
    .join("");

  document.getElementById("ml-metrics-wrapper").innerHTML = `
    <table>
      <caption class="sr-only">ML-Fehlervergleich gegen die Rohmodell-Baseline (MAE und RMSE)</caption>
      <thead>
        <tr>
          <th scope="col">Variable</th>
          <th scope="col">ML-MAE</th>
          <th scope="col">Base-MAE</th>
          <th scope="col">ML-RMSE</th>
          <th scope="col">Base-RMSE</th>
          <th scope="col">Skill</th>
          <th scope="col">Fallback</th>
        </tr>
      </thead>
      <tbody>${metricRows}</tbody>
    </table>
  `;
}

function renderSterzingHourlyTable(h48, modelsMeta) {
  const mClass = showSterzingModels ? "" : "model-col-hidden";
  const modelHeaders = modelsMeta
    .map((m) => `<th scope="col" class="${mClass}">${esc(shortModelLabel(m.label))}</th>`)
    .join("");

  const rows = h48
    .map((h) => {
      const mCells = modelsMeta
        .map((m) => {
          const mv = h.models && h.models[m.id];
          return `<td class="${mClass}">${mv && mv.t != null ? esc(fmtNum(mv.t, 1, "°")) : "--"}</td>`;
        })
        .join("");

      return `
        <tr>
          <th scope="row">${esc(fmtHourShort(h.time_local))}</th>
          <td><strong>${esc(fmtNum(h.temp_c, 1, "°C"))}</strong></td>
          <td>${esc(fmtNum(h.temp_raw_median_c, 1, "°"))} <span class="sub-muted">(${esc(fmtNum(h.temp_min_c, 1))}…${esc(fmtNum(h.temp_max_c, 1))})</span></td>
          <td>${esc(fmtNum(h.precip_mm, 1, "mm"))}</td>
          <td>${esc(fmtInt(h.snowline_m, "m"))}</td>
          <td>${esc(fmtNum(h.wind_speed_kmh, 0))} <span class="sub-muted">/ ${esc(fmtNum(h.wind_gust_kmh, 0, "km/h"))}</span></td>
          ${mCells}
        </tr>
      `;
    })
    .join("");

  document.getElementById("sterzing-hourly-wrapper").innerHTML = `
    <table>
      <caption class="sr-only">Stündliche Vorhersage für Sterzing (0–48 h)</caption>
      <thead>
        <tr>
          <th scope="col">Zeit (lokal)</th>
          <th scope="col">ML-Temp</th>
          <th scope="col">Roh-Median (Spanne)</th>
          <th scope="col">Niederschl.</th>
          <th scope="col">SFG</th>
          <th scope="col">Wind / Böen</th>
          ${modelHeaders}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

// ---------------------------------------------------------------------------
// Rosskopf View (Strikt Proxy, ml_enabled: false)
// ---------------------------------------------------------------------------

function renderRosskopf(data) {
  const rk = data.locations.rosskopf;
  const modelsMeta = data.models_meta || [];

  // Pflicht-Transparenz: unverändert aus forecast.json
  const disclaimer =
    rk.disclaimer_de ||
    "Unkorrigierter Multi-Modell- und Höhenvergleich für die Bergstation Rosskopf (1.860 m). Keine eigene amtliche Ziel-Wetterstation am Standort – kein ML-Training.";
  document.getElementById("rosskopf-disclaimer-text").textContent = disclaimer;

  const h48 = rk.hourly_48h || [];
  const first = h48[0] || {};
  const snowSum48 = h48.reduce((acc, h) => acc + Number(h.snowfall_cm ?? 0), 0);
  const precipSum48 = h48.reduce((acc, h) => acc + Number(h.precip_mm ?? 0), 0);
  const maxWind = Math.max(0, ...h48.map((h) => Number(h.wind_speed_kmh ?? 0)));
  const maxGust = Math.max(0, ...h48.map((h) => Number(h.wind_gust_kmh ?? 0)));

  const snowPill = document.getElementById("rk-snowline-pill");
  if (first.above_snowline === true) {
    snowPill.textContent = "Oberhalb Schneefallgrenze";
    snowPill.className = "pill pill-live";
  } else if (first.above_snowline === false) {
    snowPill.textContent = "Unterhalb Schneefallgrenze";
    snowPill.className = "pill pill-beta";
  } else {
    snowPill.textContent = "Proxy (ml_enabled: false)";
    snowPill.className = "pill pill-proxy";
  }

  document.getElementById("rosskopf-kpis").innerHTML = [
    kpiCard(
      "Berg-Median (1.860 m)",
      fmtNum(first.temp_c, 1, "°C"),
      `Spanne: ${fmtNum(first.temp_min_c, 1)}° bis ${fmtNum(first.temp_max_c, 1)}°`
    ),
    kpiCard(
      "ΔT vs. Sterzing Tal",
      fmtSigned(first.temp_diff_vs_sterzing_c, 1, "°C"),
      "+921 m Höhendifferenz"
    ),
    kpiCard(
      "0-°C- / Schneefallgrenze",
      first.snowline_m != null ? `~${fmtInt(first.snowline_m, "m")}` : "--",
      first.freezing_level_m != null ? `Nullgradgrenze ${fmtInt(first.freezing_level_m, "m")}` : "",
      "kpi-snow"
    ),
    kpiCard(
      "Neuschnee / Wind (48 h)",
      fmtNum(snowSum48, 1, "cm"),
      `N: ${fmtNum(precipSum48, 1, "mm")} · Wind max ${fmtNum(maxWind, 0)}/${fmtNum(maxGust, 0, "km/h")}`
    ),
  ].join("");

  document.getElementById("rosskopf-chart").innerHTML = buildHourlySvg(h48, {
    ariaLabel: "48-Stunden Multi-Modell-Temperaturspanne für Rosskopf Bergstation (1.860 m)",
    primaryLabel: "Rosskopf Rohmodell-Median (1.860 m)",
    primaryColor: "var(--snow)",
    medianKey: null,
    precipColor: "var(--rain)",
  });

  document.getElementById("rosskopf-chart-legend").innerHTML = `
    <span class="legend-item"><span class="swatch" style="background: var(--snow);"></span>Rohmodell-Median (1.860 m, kein ML)</span>
    <span class="legend-item"><span class="swatch swatch-band"></span>Spanne aller 6 Rohmodelle</span>
    <span class="legend-item"><span class="swatch" style="background: var(--rain); opacity: 0.7;"></span>Niederschlag (mm/h)</span>
  `;

  renderRosskopfHourlyTable(h48, modelsMeta);

  const days = rk.daily_7d || [];
  document.getElementById("rosskopf-daily").innerHTML = days
    .map((day) => {
      const sLine =
        day.snowline_min_m != null && day.snowline_max_m != null
          ? `${fmtInt(day.snowline_min_m)}–${fmtInt(day.snowline_max_m)} m`
          : "--";
      return `
        <article class="day-card">
          <div class="day-head">
            <span class="day-name">${esc(fmtDayLabel(day.date))}</span>
            <span class="day-badge">Proxy</span>
          </div>
          <div class="day-temp">${esc(fmtNum(day.temp_min_c, 1))}° / ${esc(fmtNum(day.temp_max_c, 1))}°</div>
          <div class="sub-muted">Modellspanne: ${esc(fmtNum(day.spread_min_c, 1))}° bis ${esc(fmtNum(day.spread_max_c, 1))}°</div>
          <div class="day-meta">
            <span>N: ${esc(fmtNum(day.precip_sum_mm, 1, "mm"))}</span>
            <span>Schnee: ${esc(fmtNum(day.snowfall_sum_cm, 1, "cm"))}</span>
            <span>SFG: ${esc(sLine)}</span>
            <span>Böen: ${esc(fmtNum(day.gust_max_kmh, 0, "km/h"))}</span>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderRosskopfHourlyTable(h48, modelsMeta) {
  const mClass = showRosskopfModels ? "" : "model-col-hidden";
  const modelHeaders = modelsMeta
    .map((m) => `<th scope="col" class="${mClass}">${esc(shortModelLabel(m.label))}</th>`)
    .join("");

  const rows = h48
    .map((h) => {
      const mCells = modelsMeta
        .map((m) => {
          const mv = h.models && h.models[m.id];
          return `<td class="${mClass}">${mv && mv.t != null ? esc(fmtNum(mv.t, 1, "°")) : "--"}</td>`;
        })
        .join("");

      return `
        <tr>
          <th scope="row">${esc(fmtHourShort(h.time_local))}</th>
          <td><strong>${esc(fmtNum(h.temp_c, 1, "°C"))}</strong> <span class="sub-muted">(${esc(fmtNum(h.temp_min_c, 1))}…${esc(fmtNum(h.temp_max_c, 1))})</span></td>
          <td>${esc(fmtSigned(h.temp_diff_vs_sterzing_c, 1, "°"))}</td>
          <td>${esc(fmtInt(h.snowline_m, "m"))}</td>
          <td>${esc(fmtNum(h.snowfall_cm, 1, "cm"))}</td>
          <td>${esc(fmtNum(h.wind_speed_kmh, 0))} <span class="sub-muted">/ ${esc(fmtNum(h.wind_gust_kmh, 0, "km/h"))}</span></td>
          ${mCells}
        </tr>
      `;
    })
    .join("");

  document.getElementById("rosskopf-hourly-wrapper").innerHTML = `
    <table>
      <caption class="sr-only">Stündlicher Multi-Modell-Vergleich für Rosskopf (1.860 m)</caption>
      <thead>
        <tr>
          <th scope="col">Zeit (lokal)</th>
          <th scope="col">Median (Spanne)</th>
          <th scope="col">ΔT Tal</th>
          <th scope="col">SFG</th>
          <th scope="col">Schnee</th>
          <th scope="col">Wind / Böen</th>
          ${modelHeaders}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

// ---------------------------------------------------------------------------
// Barrierefreie Tabs (Tastatur: Pfeil links/rechts, Pos1, Ende)
// ---------------------------------------------------------------------------

function setupTabs() {
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const panels = new Map(
    tabs.map((tab) => [tab, document.querySelector(`[aria-labelledby="${tab.id}"]`)])
  );

  function activate(selectedTab, focusTab = false) {
    for (const tab of tabs) {
      const isSelected = tab === selectedTab;
      tab.setAttribute("aria-selected", String(isSelected));
      tab.tabIndex = isSelected ? 0 : -1;
      const panel = panels.get(tab);
      if (panel) {
        panel.hidden = !isSelected;
      }
    }
    if (focusTab) {
      selectedTab.focus();
    }
    selectedTab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => activate(tab, false));
    tab.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(tab);
      let nextIdx = null;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabs.length - 1;

      if (nextIdx !== null) {
        event.preventDefault();
        activate(tabs[nextIdx], true);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Daten laden & App initialisieren
// ---------------------------------------------------------------------------

async function loadForecast() {
  const loadingEl = document.getElementById("loading-state");
  const errorEl = document.getElementById("error-state");
  const mainEl = document.getElementById("app-main");
  const offlinePill = document.getElementById("offline-pill");
  const globalPill = document.getElementById("global-mode-pill");
  const updatedLine = document.getElementById("updated-line");

  errorEl.hidden = true;
  if (!currentData) {
    loadingEl.hidden = false;
  }

  try {
    const response = await fetch(DATA_URL, { cache: "no-cache" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} beim Laden von ${DATA_URL}`);
    }
    const fromCache = response.headers.get("X-From-SW-Cache") === "1";
    const data = await response.json();
    currentData = data;

    offlinePill.hidden = !(fromCache || !navigator.onLine);
    updatedLine.textContent = `Stand: ${fmtDateTimeLocal(data.generated_at_local)} (${data.timezone || "Europe/Rome"})`;

    const status = data.status || {};
    globalPill.hidden = false;
    if (status.fallback_active || status.ml_mode === "fallback") {
      globalPill.textContent = "FALLBACK";
      globalPill.className = "pill pill-fallback";
    } else if (status.beta_badge || status.ml_mode === "beta") {
      globalPill.textContent = "BETA";
      globalPill.className = "pill pill-beta";
    } else {
      globalPill.textContent = "LIVE 37100MS";
      globalPill.className = "pill pill-live";
    }

    renderSterzing(data);
    renderRosskopf(data);

    loadingEl.hidden = true;
    mainEl.hidden = false;
  } catch (err) {
    loadingEl.hidden = true;
    if (!currentData) {
      mainEl.hidden = true;
    }
    errorEl.hidden = false;
    errorEl.textContent = `Prognosedaten konnten nicht geladen werden: ${err.message}. Bitte prüfe die Internetverbindung oder ob docs/data/forecast.json vorhanden ist.`;
  }
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {
      // Service Worker ist optional (z. B. beim Öffnen via file://).
    });
  }
}

function init() {
  setupTabs();

  document.getElementById("refresh-btn").addEventListener("click", () => {
    loadForecast();
  });

  document.getElementById("toggle-st-models").addEventListener("click", (event) => {
    showSterzingModels = !showSterzingModels;
    const btn = event.currentTarget;
    btn.setAttribute("aria-pressed", String(showSterzingModels));
    btn.textContent = showSterzingModels
      ? "Einzelmodelle ausblenden"
      : "Alle 6 Einzelmodelle einblenden";
    if (currentData) {
      renderSterzingHourlyTable(
        currentData.locations.sterzing.hourly_48h || [],
        currentData.models_meta || []
      );
    }
  });

  document.getElementById("toggle-rk-models").addEventListener("click", (event) => {
    showRosskopfModels = !showRosskopfModels;
    const btn = event.currentTarget;
    btn.setAttribute("aria-pressed", String(showRosskopfModels));
    btn.textContent = showRosskopfModels
      ? "Einzelmodelle ausblenden"
      : "Alle 6 Einzelmodelle einblenden";
    if (currentData) {
      renderRosskopfHourlyTable(
        currentData.locations.rosskopf.hourly_48h || [],
        currentData.models_meta || []
      );
    }
  });

  window.addEventListener("online", () => {
    document.getElementById("offline-pill").hidden = true;
  });
  window.addEventListener("offline", () => {
    document.getElementById("offline-pill").hidden = false;
  });

  loadForecast();
  registerServiceWorker();
}

init();
