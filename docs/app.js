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
let activeStHourIdx = 0;
let activeRkHourIdx = 0;

// ---------------------------------------------------------------------------
// Formatierungs- und DOM-Helfer (XSS-sicher durch explizites Escaping)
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
  return unit ? `${num}\u00A0${unit}` : num;
}

function fmtInt(value, unit = "") {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "--";
  }
  const num = Math.round(Number(value)).toLocaleString("de-DE");
  return unit ? `${num}\u00A0${unit}` : num;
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
  const [, m, d] = datePart.split("-");
  const hm = timePart ? timePart.slice(0, 5) : "";
  return hm ? `${d}.${m}., ${hm}\u00A0Uhr` : `${d}.${m}.`;
}

function fmtHourShort(isoLocal) {
  if (!isoLocal || typeof isoLocal !== "string") return "--";
  const [datePart, timePart] = isoLocal.split("T");
  const d = datePart ? datePart.slice(8, 10) : "";
  const m = datePart ? datePart.slice(5, 7) : "";
  const hm = timePart ? timePart.slice(0, 5) : "";
  return `${d}.${m}. ${hm}`;
}

function fmtClockOnly(isoLocal) {
  if (!isoLocal || typeof isoLocal !== "string") return "--";
  const timePart = isoLocal.split("T")[1];
  return timePart ? timePart.slice(0, 5) : "--";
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

function telemetryRow(label, value, sub = "") {
  return `
    <div class="telemetry-row">
      <dt>${esc(label)}</dt>
      <dd>${esc(value)}${sub ? `<div class="telemetry-sub">${esc(sub)}</div>` : ""}</dd>
    </div>
  `;
}

function metaStat(label, value, sub = "") {
  return `
    <div>
      <div class="meta-stat-label">${esc(label)}</div>
      <div class="meta-stat-val">${esc(value)}</div>
      ${sub ? `<div class="meta-stat-sub">${esc(sub)}</div>` : ""}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Topografischer Höhenquerschnitt (Sterzing 939 m -> Rosskopf 1.860 m)
// ---------------------------------------------------------------------------

function buildElevationProfileSvg(data, focusId) {
  const st = data.locations.sterzing;
  const rk = data.locations.rosskopf;
  const stObsTemp = st.latest_observation?.temp_c;
  const rkFirst = (rk.hourly_48h || [])[0] || {};
  const stFirst = (st.hourly_48h || [])[0] || {};

  const sfg = rkFirst.snowline_m ?? stFirst.snowline_m;
  const fz = rkFirst.freezing_level_m ?? stFirst.freezing_level_m;

  const W = 520;
  const H = 315;
  const minElev = 700;
  const maxElev = 2200;
  const padTop = 34;
  const padBottom = 38;
  const padLeft = 48;
  const padRight = 24;
  const plotH = H - padTop - padBottom;
  const yElev = (m) => {
    const clamped = Math.max(minElev, Math.min(maxElev, m));
    return padTop + ((maxElev - clamped) / (maxElev - minElev)) * plotH;
  };

  const stX = 112;
  const rkX = 410;
  const stY = yElev(939);
  const rkY = yElev(1860);
  const baseY = H - padBottom;

  const patternId = `snow-hatch-${focusId}`;
  const clipId = `mountain-clip-${focusId}`;

  // Organisches Alpen-Höhenprofil (Sterzing Tal -> Hang -> Rosskopf Gipfelgrat)
  const terrainPath = [
    `M ${padLeft},${baseY}`,
    `L ${padLeft},${yElev(960).toFixed(1)}`,
    `L ${stX},${stY.toFixed(1)}`,
    `L 168,${yElev(970).toFixed(1)}`,
    `L 232,${yElev(1190).toFixed(1)}`,
    `L 296,${yElev(1460).toFixed(1)}`,
    `L 354,${yElev(1690).toFixed(1)}`,
    `L ${rkX},${rkY.toFixed(1)}`,
    `L 458,${yElev(1985).toFixed(1)}`,
    `L ${W - padRight},${yElev(1910).toFixed(1)}`,
    `L ${W - padRight},${baseY}`,
    "Z",
  ].join(" ");

  const ridgePath = [
    `M ${padLeft},${yElev(960).toFixed(1)}`,
    `L ${stX},${stY.toFixed(1)}`,
    `L 168,${yElev(970).toFixed(1)}`,
    `L 232,${yElev(1190).toFixed(1)}`,
    `L 296,${yElev(1460).toFixed(1)}`,
    `L 354,${yElev(1690).toFixed(1)}`,
    `L ${rkX},${rkY.toFixed(1)}`,
    `L 458,${yElev(1985).toFixed(1)}`,
    `L ${W - padRight},${yElev(1910).toFixed(1)}`,
  ].join(" ");

  // Höhenlinien-Raster (1000 / 1500 / 2000 m)
  const grid = [1000, 1500, 2000]
    .map((elev) => {
      const y = yElev(elev);
      return `
        <line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${W - padRight}" y2="${y.toFixed(1)}"
              stroke="currentColor" stroke-opacity="0.14" stroke-width="1" />
        <text x="${padLeft - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end"
              font-family="var(--font-mono)" font-size="10" fill="currentColor" opacity="0.62">${elev}</text>
      `;
    })
    .join("");

  // Schraffur oberhalb der Schneefallgrenze
  let snowBand = "";
  let sfgLine = "";
  if (sfg != null) {
    const sfgY = yElev(sfg);
    snowBand = `
      <rect x="${padLeft}" y="${padTop}" width="${W - padLeft - padRight}" height="${Math.max(0, sfgY - padTop).toFixed(1)}"
            fill="url(#${patternId})" clip-path="url(#${clipId})" />
    `;
    sfgLine = `
      <line x1="${padLeft}" y1="${sfgY.toFixed(1)}" x2="${W - padRight}" y2="${sfgY.toFixed(1)}"
            stroke="var(--accent)" stroke-width="1.6" />
      <text x="${padLeft + 6}" y="${Math.max(padTop + 12, sfgY - 5).toFixed(1)}"
            font-family="var(--font-mono)" font-size="10.2" font-weight="600" fill="var(--accent)">SFG ~${fmtInt(sfg, "m")}</text>
    `;
  }

  let fzLine = "";
  if (fz != null) {
    const fzY = yElev(fz);
    fzLine = `
      <line x1="${padLeft}" y1="${fzY.toFixed(1)}" x2="${W - padRight}" y2="${fzY.toFixed(1)}"
            stroke="currentColor" stroke-opacity="0.58" stroke-width="1.2" stroke-dasharray="5 4" />
      <text x="${padLeft + 6}" y="${Math.max(padTop + 12, fzY - 5).toFixed(1)}"
            font-family="var(--font-mono)" font-size="9.8" fill="currentColor" opacity="0.72">0 °C ${fmtInt(fz, "m")}</text>
    `;
  }

  const stActive = focusId === "sterzing";
  const rkActive = focusId === "rosskopf";
  const stTempStr = stObsTemp != null ? fmtNum(stObsTemp, 1, "°C") : fmtNum(stFirst.temp_c, 1, "°C");
  const rkTempStr = fmtNum(rkFirst.temp_c, 1, "°C");

  return `
    <svg class="elevation-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Höhenprofil zwischen Sterzing (939 m) und Rosskopf (1.860 m) mit Schneefallgrenze">
      <defs>
        <pattern id="${patternId}" width="8" height="8" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
          <line x1="0" y1="0" x2="0" y2="8" stroke="var(--accent)" stroke-opacity="0.28" stroke-width="2" />
        </pattern>
        <clipPath id="${clipId}">
          <path d="${terrainPath}" />
        </clipPath>
      </defs>

      ${grid}
      <path d="${terrainPath}" fill="currentColor" fill-opacity="0.09" />
      ${snowBand}
      ${fzLine}
      ${sfgLine}
      <path d="${ridgePath}" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linejoin="round" />

      <!-- Marker Sterzing 939 m -->
      <line x1="${stX}" y1="${stY.toFixed(1)}" x2="${stX}" y2="${baseY}" stroke="currentColor" stroke-opacity="0.22" stroke-dasharray="2 3" />
      <circle cx="${stX}" cy="${stY.toFixed(1)}" r="${stActive ? "6.5" : "4.5"}"
              fill="${stActive ? "var(--accent)" : "var(--bg)"}" stroke="${stActive ? "var(--accent)" : "currentColor"}" stroke-width="2" />
      <text x="${stX}" y="${(stY - 25).toFixed(1)}" text-anchor="middle"
            font-family="var(--font-display)" font-size="13.5" font-weight="700" fill="${stActive ? "var(--accent)" : "currentColor"}">${esc(stTempStr)}</text>
      <text x="${stX}" y="${(stY - 11).toFixed(1)}" text-anchor="middle"
            font-family="var(--font-mono)" font-size="9.5" fill="currentColor" opacity="0.78">Sterzing 939 m</text>

      <!-- Marker Rosskopf 1.860 m -->
      <line x1="${rkX}" y1="${rkY.toFixed(1)}" x2="${rkX}" y2="${baseY}" stroke="currentColor" stroke-opacity="0.22" stroke-dasharray="2 3" />
      <circle cx="${rkX}" cy="${rkY.toFixed(1)}" r="${rkActive ? "6.5" : "4.5"}"
              fill="${rkActive ? "var(--accent)" : "var(--bg)"}" stroke="${rkActive ? "var(--accent)" : "currentColor"}" stroke-width="2" />
      <text x="${rkX}" y="${(rkY - 25).toFixed(1)}" text-anchor="middle"
            font-family="var(--font-display)" font-size="13.5" font-weight="700" fill="${rkActive ? "var(--accent)" : "currentColor"}">${esc(rkTempStr)}</text>
      <text x="${rkX}" y="${(rkY - 11).toFixed(1)}" text-anchor="middle"
            font-family="var(--font-mono)" font-size="9.5" fill="currentColor" opacity="0.78">Rosskopf 1.860 m</text>

      <!-- Fußachse -->
      <line x1="${padLeft}" y1="${baseY}" x2="${W - padRight}" y2="${baseY}" stroke="currentColor" stroke-opacity="0.35" stroke-width="1" />
      <text x="${stX}" y="${H - 15}" text-anchor="middle" font-family="var(--font-mono)" font-size="9.5" fill="currentColor" opacity="0.62">37100MS</text>
      <text x="${rkX}" y="${H - 15}" text-anchor="middle" font-family="var(--font-mono)" font-size="9.5" fill="currentColor" opacity="0.62">PROXY (KEIN ML)</text>
    </svg>
  `;
}

// ---------------------------------------------------------------------------
// 48-h-Redaktionsdiagramm mit Nachtzonen, Tageswechsel, Callouts & Scrubber
// ---------------------------------------------------------------------------

function buildHourlySvg(hourly, options) {
  const {
    chartId,
    ariaLabel,
    primaryLabel,
    medianKey = null,
    activeIdx = 0,
  } = options;

  const valid = (hourly || []).filter(
    (h) => h.temp_c !== null && h.temp_c !== undefined
  );
  if (valid.length < 2) {
    return { html: `<p class="sub-muted">Zu wenige Stundenwerte für ein Diagramm vorhanden.</p>`, valid: [] };
  }

  const W = 920;
  const H = 290;
  const pad = { top: 30, right: 48, bottom: 38, left: 46 };
  const innerW = W - pad.left - pad.right;
  const innerH = H - pad.top - pad.bottom;

  const allTemps = [];
  let maxPrecip = 0.5;
  let minIdx = 0;
  let maxIdx = 0;
  valid.forEach((h, i) => {
    const t = Number(h.temp_c);
    if (t < Number(valid[minIdx].temp_c)) minIdx = i;
    if (t > Number(valid[maxIdx].temp_c)) maxIdx = i;
    allTemps.push(t);
    if (h.temp_min_c != null) allTemps.push(Number(h.temp_min_c));
    if (h.temp_max_c != null) allTemps.push(Number(h.temp_max_c));
    if (medianKey && h[medianKey] != null) allTemps.push(Number(h[medianKey]));
    const p = Number(h.precip_mm ?? 0);
    if (p > maxPrecip) maxPrecip = p;
  });

  let tMin = Math.floor(Math.min(...allTemps, 0) - 1.5);
  let tMax = Math.ceil(Math.max(...allTemps, 1) + 1.5);
  if (tMax - tMin < 5) tMax = tMin + 5;
  const pScaleMax = Math.max(2, Math.ceil(maxPrecip * 1.25));

  const xAt = (i) => pad.left + (i / (valid.length - 1)) * innerW;
  const yTemp = (t) => pad.top + ((tMax - t) / (tMax - tMin)) * innerH;
  const yPrecip = (p) => pad.top + innerH - (p / pScaleMax) * (innerH * 0.38);

  // Nachtschattierung (18:00–06:00 Lokalzeit)
  const nightRects = [];
  let nightStart = null;
  for (let i = 0; i < valid.length; i++) {
    const hr = Number((valid[i].time_local || "").slice(11, 13));
    const isNight = hr >= 18 || hr < 6;
    if (isNight && nightStart === null) nightStart = i;
    if ((!isNight || i === valid.length - 1) && nightStart !== null) {
      const endI = isNight ? i : i - 1;
      const x1 = xAt(Math.max(0, nightStart - 0.3));
      const x2 = xAt(Math.min(valid.length - 1, endI + 0.3));
      nightRects.push(
        `<rect x="${x1.toFixed(1)}" y="${pad.top}" width="${Math.max(0, x2 - x1).toFixed(1)}" height="${innerH}" fill="var(--night)" />`
      );
      nightStart = null;
    }
  }

  // Mitternachts-Tagesgrenzen
  const dayDividers = [];
  for (let i = 1; i < valid.length; i++) {
    const prevDate = (valid[i - 1].time_local || "").slice(0, 10);
    const currDate = (valid[i].time_local || "").slice(0, 10);
    if (currDate !== prevDate) {
      const x = xAt(i);
      dayDividers.push(`
        <line x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${pad.top + innerH}"
              stroke="currentColor" stroke-opacity="0.28" stroke-width="1" />
        <text x="${(x + 6).toFixed(1)}" y="${pad.top - 10}"
              font-family="var(--font-mono)" font-size="10" font-weight="600" fill="currentColor" opacity="0.72">${esc(fmtDayLabel(currDate))}</text>
      `);
    }
  }

  // Horizontale Temperatur-Hilfslinien
  const step = tMax - tMin > 16 ? 5 : 2;
  const gridLines = [];
  for (let t = Math.ceil(tMin / step) * step; t <= tMax; t += step) {
    const y = yTemp(t);
    const isZero = t === 0;
    gridLines.push(`
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}"
            stroke="currentColor" stroke-opacity="${isZero ? "0.48" : "0.1"}"
            stroke-width="${isZero ? "1.1" : "1"}" ${isZero ? 'stroke-dasharray="4 4"' : ""} />
      <text x="${pad.left - 9}" y="${(y + 4).toFixed(1)}" text-anchor="end"
            font-family="var(--font-mono)" font-size="10.5" fill="currentColor" opacity="0.65">${t}°</text>
    `);
  }

  const precipAxis = `
    <text x="${W - pad.right + 8}" y="${(pad.top + innerH + 4).toFixed(1)}" font-family="var(--font-mono)" font-size="9.5" fill="var(--precip)">0</text>
    <text x="${W - pad.right + 8}" y="${(yPrecip(pScaleMax) + 4).toFixed(1)}" font-family="var(--font-mono)" font-size="9.5" fill="var(--precip)">${pScaleMax}mm</text>
  `;

  // X-Achse alle 6 Stunden
  const xLabels = [];
  for (let i = 0; i < valid.length; i += 6) {
    const x = xAt(i);
    xLabels.push(`
      <line x1="${x.toFixed(1)}" y1="${pad.top + innerH}" x2="${x.toFixed(1)}" y2="${pad.top + innerH + 5}"
            stroke="currentColor" stroke-opacity="0.3" />
      <text x="${x.toFixed(1)}" y="${H - 12}" text-anchor="middle"
            font-family="var(--font-mono)" font-size="10" fill="currentColor" opacity="0.7">${esc(fmtClockOnly(valid[i].time_local))}</text>
    `);
  }

  // Niederschlag-Balken
  const barW = Math.max(4, (innerW / valid.length) * 0.56);
  const bars = valid
    .map((h, i) => {
      const p = Number(h.precip_mm ?? 0);
      if (p <= 0) return "";
      const y = yPrecip(p);
      return `<rect x="${(xAt(i) - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${(pad.top + innerH - y).toFixed(1)}" fill="var(--precip)" opacity="0.45" />`;
    })
    .join("");

  // Modellspanne-Fläche + feine Randlinien
  const upperLinePts = valid.map(
    (h, i) => `${xAt(i).toFixed(1)},${yTemp(Number(h.temp_max_c ?? h.temp_c)).toFixed(1)}`
  );
  const lowerLinePts = valid.map(
    (h, i) => `${xAt(i).toFixed(1)},${yTemp(Number(h.temp_min_c ?? h.temp_c)).toFixed(1)}`
  );
  const bandPath = `M ${upperLinePts.join(" L ")} L ${[...lowerLinePts].reverse().join(" L ")} Z`;

  let medianPolyline = "";
  if (medianKey) {
    const medPts = valid
      .filter((h) => h[medianKey] != null)
      .map((h) => `${xAt(valid.indexOf(h)).toFixed(1)},${yTemp(Number(h[medianKey])).toFixed(1)}`)
      .join(" ");
    if (medPts) {
      medianPolyline = `<polyline points="${medPts}" fill="none" stroke="currentColor" stroke-opacity="0.52" stroke-width="1.5" stroke-dasharray="5 4" />`;
    }
  }

  const mainPts = valid
    .map((h, i) => `${xAt(i).toFixed(1)},${yTemp(Number(h.temp_c)).toFixed(1)}`)
    .join(" ");

  // Direkte Min-/Max-Callout-Beschriftung an der Hauptkurve
  const minX = xAt(minIdx);
  const minY = yTemp(Number(valid[minIdx].temp_c));
  const maxX = xAt(maxIdx);
  const maxY = yTemp(Number(valid[maxIdx].temp_c));
  const minAnchor = minIdx > valid.length - 7 ? "end" : minIdx < 5 ? "start" : "middle";
  const maxAnchor = maxIdx > valid.length - 7 ? "end" : maxIdx < 5 ? "start" : "middle";

  const clampedIdx = Math.max(0, Math.min(valid.length - 1, activeIdx));
  const actX = xAt(clampedIdx);
  const actY = yTemp(Number(valid[clampedIdx].temp_c));

  const html = `
    <svg id="${chartId}" class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">
      ${nightRects.join("")}
      ${gridLines.join("")}
      ${dayDividers.join("")}
      ${precipAxis}
      ${bars}
      <path d="${bandPath}" fill="var(--spread)" />
      <polyline points="${upperLinePts.join(" ")}" fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="1" />
      <polyline points="${lowerLinePts.join(" ")}" fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="1" />
      ${medianPolyline}
      <polyline points="${mainPts}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round">
        <title>${esc(primaryLabel)}</title>
      </polyline>

      <!-- Min / Max Callouts -->
      <circle cx="${maxX.toFixed(1)}" cy="${maxY.toFixed(1)}" r="3.2" fill="var(--accent)" />
      <text x="${maxX.toFixed(1)}" y="${Math.max(pad.top + 11, maxY - 9).toFixed(1)}" text-anchor="${maxAnchor}"
            font-family="var(--font-mono)" font-size="10.2" font-weight="600" fill="var(--text)">Max ${esc(fmtNum(valid[maxIdx].temp_c, 1, "°"))}</text>

      <circle cx="${minX.toFixed(1)}" cy="${minY.toFixed(1)}" r="3.2" fill="var(--accent)" />
      <text x="${minX.toFixed(1)}" y="${Math.min(pad.top + innerH - 6, minY + 17).toFixed(1)}" text-anchor="${minAnchor}"
            font-family="var(--font-mono)" font-size="10.2" font-weight="600" fill="var(--text)">Min ${esc(fmtNum(valid[minIdx].temp_c, 1, "°"))}</text>

      <!-- Interaktiver Scrubber -->
      <g class="scrubber-layer" pointer-events="none">
        <line class="scrub-line" x1="${actX.toFixed(1)}" y1="${pad.top}" x2="${actX.toFixed(1)}" y2="${pad.top + innerH}"
              stroke="var(--text)" stroke-opacity="0.5" stroke-width="1.2" />
        <circle class="scrub-dot" cx="${actX.toFixed(1)}" cy="${actY.toFixed(1)}" r="5"
                fill="var(--bg)" stroke="var(--accent)" stroke-width="2.5" />
      </g>

      <!-- Unsichtbare Trefferfläche für Maus / Touch -->
      <rect class="scrubber-hit" x="${pad.left}" y="${pad.top}" width="${innerW}" height="${innerH}"
            fill="transparent" />

      <line x1="${pad.left}" y1="${pad.top + innerH}" x2="${W - pad.right}" y2="${pad.top + innerH}" stroke="currentColor" stroke-opacity="0.32" stroke-width="1" />
      ${xLabels.join("")}
    </svg>
  `;

  return { html, valid, W, pad, innerW, innerH, tMin, tMax };
}

// ---------------------------------------------------------------------------
// Horizontaler 6-Modell-Vergleichsstreifen (Dot Plot) für eine Stunde
// ---------------------------------------------------------------------------

function buildModelSpreadStripSvg(hourItem, modelsMeta, showMlMarker) {
  if (!hourItem || !hourItem.models) {
    return `<p class="sub-muted">Keine Einzelmodellwerte für diese Stunde.</p>`;
  }

  const pts = [];
  for (const m of modelsMeta) {
    const mv = hourItem.models[m.id];
    if (mv && mv.t != null) {
      pts.push({ id: m.id, label: shortModelLabel(m.label), t: Number(mv.t) });
    }
  }
  if (!pts.length) {
    return `<p class="sub-muted">Für diese Stunde liegen keine Einzelmodellwerte vor (z.&nbsp;B. nach Horizontende von ICON-CH1).</p>`;
  }

  const allVals = pts.map((p) => p.t);
  if (showMlMarker && hourItem.temp_c != null) {
    allVals.push(Number(hourItem.temp_c));
  }
  let vMin = Math.floor(Math.min(...allVals) - 1);
  let vMax = Math.ceil(Math.max(...allVals) + 1);
  if (vMax - vMin < 3) vMax = vMin + 3;

  const W = 920;
  const H = 96;
  const padL = 32;
  const padR = 32;
  const axisY = 48;
  const xOf = (v) => padL + ((v - vMin) / (vMax - vMin)) * (W - padL - padR);

  const ticks = [];
  const step = vMax - vMin > 10 ? 2 : 1;
  for (let v = vMin; v <= vMax; v += step) {
    const x = xOf(v);
    ticks.push(`
      <line x1="${x.toFixed(1)}" y1="${axisY - 4}" x2="${x.toFixed(1)}" y2="${axisY + 4}" stroke="currentColor" stroke-opacity="0.3" />
      <text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-family="var(--font-mono)" font-size="9.5" fill="currentColor" opacity="0.62">${v}°</text>
    `);
  }

  const sorted = [...pts].sort((a, b) => a.t - b.t);
  const spanLine = `<line x1="${xOf(sorted[0].t).toFixed(1)}" y1="${axisY}" x2="${xOf(sorted[sorted.length - 1].t).toFixed(1)}" y2="${axisY}" stroke="currentColor" stroke-opacity="0.38" stroke-width="2" />`;

  // Abwechselnde Label-Höhen über/unter der Achse vermeiden Überlappungen
  const dots = sorted
    .map((p, idx) => {
      const x = xOf(p.t);
      const above = idx % 2 === 0;
      const ly = above ? axisY - 18 : axisY + 24;
      const tickEnd = above ? axisY - 10 : axisY + 12;
      return `
        <line x1="${x.toFixed(1)}" y1="${axisY}" x2="${x.toFixed(1)}" y2="${tickEnd}" stroke="currentColor" stroke-opacity="0.35" stroke-width="1" />
        <circle cx="${x.toFixed(1)}" cy="${axisY}" r="4.5" fill="var(--text)" stroke="var(--band-bg)" stroke-width="1.5" />
        <text x="${x.toFixed(1)}" y="${ly}" text-anchor="middle" font-family="var(--font-mono)" font-size="9.5" fill="currentColor">
          ${esc(p.label)} ${esc(fmtNum(p.t, 1))}°
        </text>
      `;
    })
    .join("");

  let mlMarker = "";
  if (showMlMarker && hourItem.temp_c != null) {
    const x = xOf(Number(hourItem.temp_c));
    mlMarker = `
      <polygon points="${x.toFixed(1)},${axisY - 9} ${(x + 6).toFixed(1)},${axisY} ${x.toFixed(1)},${axisY + 9} ${(x - 6).toFixed(1)},${axisY}"
               fill="var(--accent)" stroke="var(--band-bg)" stroke-width="1.5" />
    `;
  }

  return `
    <svg class="spread-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Temperaturverteilung der sechs Einzelmodelle">
      <line x1="${padL}" y1="${axisY}" x2="${W - padR}" y2="${axisY}" stroke="currentColor" stroke-opacity="0.16" stroke-width="1" />
      ${ticks.join("")}
      ${spanLine}
      ${dots}
      ${mlMarker}
    </svg>
  `;
}

// ---------------------------------------------------------------------------
// 7-Tage-Liste mit inline Temperatur-Spannenbalken
// ---------------------------------------------------------------------------

function buildDailyLedgerHtml(days, isRosskopf = false) {
  if (!days || !days.length) return "";
  const allVals = [];
  for (const d of days) {
    if (d.spread_min_c != null) allVals.push(Number(d.spread_min_c));
    if (d.spread_max_c != null) allVals.push(Number(d.spread_max_c));
    if (d.temp_min_c != null) allVals.push(Number(d.temp_min_c));
    if (d.temp_max_c != null) allVals.push(Number(d.temp_max_c));
  }
  const gMin = Math.floor(Math.min(...allVals, 0) - 1);
  const gMax = Math.ceil(Math.max(...allVals, 1) + 1);
  const span = Math.max(1, gMax - gMin);
  const pct = (v) => `${(((v - gMin) / span) * 100).toFixed(2)}%`;
  const zeroHtml = gMin < 0 && gMax > 0 ? `<span class="range-zero" style="inset-inline-start:${pct(0)};" title="0 °C"></span>` : "";

  return days
    .map((day) => {
      const isLive = !isRosskopf && day.mode === "ml_live";
      const isBeta = !isRosskopf && day.mode === "ml_beta";
      const modeClass = isLive || isBeta ? "ledger-mode ledger-mode-accent" : "ledger-mode";
      const modeText = isRosskopf
        ? "Proxy · Kein ML"
        : isLive
        ? "ML-LIVE"
        : isBeta
        ? "ML-BETA"
        : day.mode === "fallback_raw"
        ? "Fallback"
        : "Rohmodell-Trend";

      const spMin = day.spread_min_c ?? day.temp_min_c;
      const spMax = day.spread_max_c ?? day.temp_max_c;
      const tMin = day.temp_min_c ?? spMin;
      const tMax = day.temp_max_c ?? spMax;

      const whiskerLeft = pct(spMin);
      const whiskerW = `${Math.max(1, ((spMax - spMin) / span) * 100).toFixed(2)}%`;
      const barLeft = pct(tMin);
      const barW = `${Math.max(2, ((tMax - tMin) / span) * 100).toFixed(2)}%`;
      const barClass = isLive || isBeta ? "range-bar range-bar-accent" : "range-bar";

      const sLine =
        day.snowline_min_m != null && day.snowline_max_m != null
          ? `${fmtInt(day.snowline_min_m)}–${fmtInt(day.snowline_max_m)} m`
          : "--";

      return `
        <li class="ledger-row">
          <div class="ledger-day">
            <span class="ledger-date">${esc(fmtDayLabel(day.date))}</span>
            <span class="${modeClass}">${esc(modeText)}</span>
          </div>
          <div class="ledger-mobile-temps">
            <span class="ledger-num ledger-num-min">${esc(fmtNum(day.temp_min_c, 1, "°"))}</span>
            <div class="range-track" aria-label="Spanne ${esc(fmtNum(tMin, 1))} bis ${esc(fmtNum(tMax, 1))} Grad, Modellstreuung ${esc(fmtNum(spMin, 1))} bis ${esc(fmtNum(spMax, 1))} Grad">
              <span class="range-axis"></span>
              ${zeroHtml}
              <span class="range-whisker" style="inset-inline-start:${whiskerLeft}; inline-size:${whiskerW};"></span>
              <span class="${barClass}" style="inset-inline-start:${barLeft}; inline-size:${barW};"></span>
            </div>
            <span class="ledger-num">${esc(fmtNum(day.temp_max_c, 1, "°"))}</span>
          </div>
          <div class="ledger-meta">
            <span><strong>${esc(fmtNum(day.precip_sum_mm, 1, "mm"))}</strong> Niederschlag</span>
            ${day.snowfall_sum_cm > 0 ? `<span><strong>${esc(fmtNum(day.snowfall_sum_cm, 1, "cm"))}</strong> Schnee</span>` : ""}
            <span>SFG ${esc(sLine)}</span>
            <span>Böen ${esc(fmtNum(day.gust_max_kmh, 0, "km/h"))}</span>
          </div>
        </li>
      `;
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Interaktiven Diagramm-Scrubber verbinden
// ---------------------------------------------------------------------------

function wireChartScrubber(meta, readoutEl, stripEl, stripLabelEl, modelsMeta, isSterzing) {
  if (!meta.valid.length) return;
  const svg = document.getElementById(isSterzing ? "sterzing-chart-svg" : "rosskopf-chart-svg");
  if (!svg) return;
  const hit = svg.querySelector(".scrubber-hit");
  const line = svg.querySelector(".scrub-line");
  const dot = svg.querySelector(".scrub-dot");

  function updateIndex(idx) {
    const clamped = Math.max(0, Math.min(meta.valid.length - 1, idx));
    if (isSterzing) activeStHourIdx = clamped;
    else activeRkHourIdx = clamped;

    const h = meta.valid[clamped];
    const x = meta.pad.left + (clamped / (meta.valid.length - 1)) * meta.innerW;
    const y = meta.pad.top + ((meta.tMax - Number(h.temp_c)) / (meta.tMax - meta.tMin)) * meta.innerH;
    line.setAttribute("x1", x.toFixed(1));
    line.setAttribute("x2", x.toFixed(1));
    dot.setAttribute("cx", x.toFixed(1));
    dot.setAttribute("cy", y.toFixed(1));

    readoutEl.innerHTML = isSterzing
      ? `
        <span class="scrub-time">${esc(fmtHourShort(h.time_local))} Uhr</span>
        <span class="scrub-values">
          <span><strong>${esc(fmtNum(h.temp_c, 1, "°C"))}</strong> Prognose</span>
          <span>Roh-Median ${esc(fmtNum(h.temp_raw_median_c, 1, "°"))} (${esc(fmtNum(h.temp_min_c, 1))}…${esc(fmtNum(h.temp_max_c, 1))})</span>
          <span>N ${esc(fmtNum(h.precip_mm, 1, "mm"))}</span>
          <span>SFG ${esc(fmtInt(h.snowline_m, "m"))}</span>
          <span>Wind ${esc(fmtNum(h.wind_speed_kmh, 0, "km/h"))}</span>
        </span>
      `
      : `
        <span class="scrub-time">${esc(fmtHourShort(h.time_local))} Uhr</span>
        <span class="scrub-values">
          <span><strong>${esc(fmtNum(h.temp_c, 1, "°C"))}</strong> Median</span>
          <span>Spanne ${esc(fmtNum(h.temp_min_c, 1))}…${esc(fmtNum(h.temp_max_c, 1))}°</span>
          <span>ΔT Tal ${esc(fmtSigned(h.temp_diff_vs_sterzing_c, 1, "°"))}</span>
          <span>Schnee ${esc(fmtNum(h.snowfall_cm, 1, "cm"))}</span>
          <span>Böen ${esc(fmtNum(h.wind_gust_kmh, 0, "km/h"))}</span>
        </span>
      `;

    stripLabelEl.textContent = `Stunde ${fmtHourShort(h.time_local)} Uhr${isSterzing ? " · Raute = ML-Wert" : ""}`;
    stripEl.innerHTML = buildModelSpreadStripSvg(h, modelsMeta, isSterzing);
  }

  function handlePointer(clientX) {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((clientX - rect.left) / rect.width) * meta.W;
    const frac = (svgX - meta.pad.left) / meta.innerW;
    const idx = Math.round(frac * (meta.valid.length - 1));
    updateIndex(idx);
  }

  hit.addEventListener("pointermove", (e) => handlePointer(e.clientX));
  hit.addEventListener("pointerdown", (e) => handlePointer(e.clientX));
  updateIndex(isSterzing ? activeStHourIdx : activeRkHourIdx);
}

// ---------------------------------------------------------------------------
// Sterzing View
// ---------------------------------------------------------------------------

function renderSterzing(data) {
  const status = data.status || {};
  const st = data.locations.sterzing;
  const modelsMeta = data.models_meta || [];
  const h48 = st.hourly_48h || [];

  // Status-Hinweis
  const bannerEl = document.getElementById("sterzing-status-banner");
  const liveCount = status.live_pairs_count ?? 0;
  const liveReq = status.live_pairs_required ?? 120;

  if (status.fallback_active || status.ml_mode === "fallback") {
    bannerEl.innerHTML = `
      <div class="notice-bar notice-danger" role="alert">
        <div class="notice-head">
          <span>Automatisches Fallback aktiv</span>
          <span class="status-tag status-tag-danger">FALLBACK</span>
        </div>
        <p>${esc(status.fallback_reason || "Mindestens eine Zielvariable nutzt vorsorglich den Rohmodell-Median.")}</p>
      </div>
    `;
  } else if (status.beta_badge || status.ml_mode === "beta") {
    bannerEl.innerHTML = `
      <div class="notice-bar notice-warn" role="note">
        <div class="notice-head">
          <span>ML-Kaltstart auf Proxy-Historie</span>
          <span class="status-tag status-tag-warn">BETA &middot; ${esc(liveCount)} / ${esc(liveReq)} Live-Paare</span>
        </div>
        <p>Das System sammelt alle drei Stunden echte Messwert-Paare für <code>37100MS</code>. Sobald 120&nbsp;Paare erreicht sind, wechselt es automatisch auf Live-Training.</p>
      </div>
    `;
  } else {
    bannerEl.innerHTML = `
      <div class="notice-bar notice-accent" role="note">
        <div class="notice-head">
          <span>Live-Training auf Station 37100MS aktiv</span>
          <span class="status-tag status-tag-accent">LIVE &middot; ${esc(liveCount)} Paare</span>
        </div>
        <p>Die 0&ndash;48-h-Korrektur lernt direkt aus verifizierten Messwerten der amtlichen Talstation Sterzing.</p>
      </div>
    `;
  }

  // Aktuelle Messung + redaktioneller Wettersatz
  const obs = st.latest_observation;
  const temps = h48.map((h) => h.temp_c).filter((v) => v != null).map(Number);
  const precips = h48.map((h) => h.precip_mm).filter((v) => v != null).map(Number);
  const winds = h48.map((h) => h.wind_speed_kmh).filter((v) => v != null).map(Number);
  const gusts = h48.map((h) => h.wind_gust_kmh).filter((v) => v != null).map(Number);
  const snowlines = h48.map((h) => h.snowline_m).filter((v) => v != null).map(Number);
  const precipSum = precips.reduce((a, b) => a + b, 0);

  if (obs) {
    document.getElementById("obs-kicker").textContent =
      `Station 37100MS · Südtirol Open Data · ${fmtDateTimeLocal(obs.observed_at_local)}`;
    document.getElementById("sterzing-obs-temp").textContent = fmtNum(obs.temp_c, 1, "°C");
    document.getElementById("sterzing-obs-meta").textContent =
      `Talboden 939 m · Luftfeuchte ${fmtInt(obs.rel_humidity_pct, "%")}`;
    document.getElementById("sterzing-obs-list").innerHTML = [
      telemetryRow("Luftdruck", fmtNum(obs.pressure_hpa, 1, "hPa"), "Auf Stationsniveau reduziert"),
      telemetryRow("Niederschlag", fmtNum(obs.precip_mm, 1, "mm"), obs.global_rad_wm2 != null ? `Strahlung ${fmtInt(obs.global_rad_wm2, "W/m²")}` : ""),
      telemetryRow("Mittelwind", fmtNum(obs.wind_speed_kmh, 1, "km/h"), obs.wind_dir ? `Aus ${obs.wind_dir}` : ""),
      telemetryRow("Windböen", fmtNum(obs.wind_gust_kmh, 1, "km/h"), "Spitze im Messintervall"),
    ].join("");
  } else {
    document.getElementById("sterzing-obs-temp").textContent = "--";
    document.getElementById("sterzing-obs-list").innerHTML = telemetryRow("Status", "Keine Messung");
  }

  const dispatchParts = [];
  if (temps.length) {
    dispatchParts.push(
      `In den kommenden 48 Stunden bewegt sich Sterzing zwischen ${fmtNum(Math.min(...temps), 1, "°C")} und ${fmtNum(Math.max(...temps), 1, "°C")}.`
    );
  }
  if (precipSum > 0.2) {
    dispatchParts.push(
      `Es fallen voraussichtlich rund ${fmtNum(precipSum, 1, "mm")} Niederschlag` +
      (snowlines.length ? ` bei einer Schneefallgrenze um ${fmtInt(Math.min(...snowlines))}–${fmtInt(Math.max(...snowlines))}\u00A0m.` : ".")
    );
  } else {
    dispatchParts.push("Nennenswerter Niederschlag ist in den nächsten 48 Stunden kaum in Sicht.");
  }
  document.getElementById("sterzing-dispatch").textContent = dispatchParts.join(" ");

  // Höhenprofil
  document.getElementById("sterzing-elevation-svg").innerHTML = buildElevationProfileSvg(data, "sterzing");
  const rkFirst = (data.locations.rosskopf.hourly_48h || [])[0] || {};
  document.getElementById("sterzing-elevation-caption").textContent =
    rkFirst.snowline_m != null
      ? `Schraffiert: Höhenbereich oberhalb der geschätzten Schneefallgrenze (~${fmtInt(rkFirst.snowline_m, "m")}). Temperaturdifferenz zum Rosskopf aktuell ${fmtSigned(rkFirst.temp_diff_vs_sterzing_c, 1, "°C")}.`
      : "Direktvergleich zwischen der amtlichen Talstation Sterzing (939 m) und dem Modellpunkt Rosskopf (1.860 m).";

  // 48h Zusammenfassung + Diagramm
  const stModeLabel =
    status.ml_mode === "live"
      ? "ML-LIVE"
      : status.ml_mode === "beta"
      ? "ML-BETA"
      : "Fallback";
  document.getElementById("st-48h-sub").textContent =
    `Aktiver Modus: ${stModeLabel}. Die dunklen Bänder markieren Nachtstunden (18–06 Uhr), die graue Fläche zeigt die volle Streuung der sechs Rohmodelle.`;

  document.getElementById("sterzing-48h-strip").innerHTML = [
    metaStat("Temperatur 48 h", temps.length ? `${fmtNum(Math.min(...temps), 1)}° / ${fmtNum(Math.max(...temps), 1)}°` : "--", "Min / Max"),
    metaStat("Niederschlag 48 h", fmtNum(precipSum, 1, "mm"), "Summe"),
    metaStat("Schneefallgrenze", snowlines.length ? `${fmtInt(Math.min(...snowlines))}–${fmtInt(Math.max(...snowlines))} m` : "--", "Aus 0-°C-Grenze"),
    metaStat("Windspitze", winds.length ? fmtNum(Math.max(...winds), 0, "km/h") : "--", gusts.length ? `Böen bis ${fmtNum(Math.max(...gusts), 0, "km/h")}` : ""),
  ].join("");

  const chartMeta = buildHourlySvg(h48, {
    chartId: "sterzing-chart-svg",
    ariaLabel: "Interaktives 48-Stunden-Temperatur- und Niederschlagsdiagramm für Sterzing Stadt",
    primaryLabel: `Sterzing ${stModeLabel}`,
    medianKey: "temp_raw_median_c",
    activeIdx: activeStHourIdx,
  });
  document.getElementById("sterzing-chart").innerHTML = chartMeta.html;
  document.getElementById("sterzing-chart-legend").innerHTML = `
    <span class="legend-item"><span class="swatch" style="background: var(--accent);"></span>${esc(stModeLabel)} Temperatur</span>
    <span class="legend-item"><span class="swatch" style="border-top: 2px dashed currentColor; opacity: 0.55;"></span>Rohmodell-Median</span>
    <span class="legend-item"><span class="swatch swatch-band"></span>Spanne der 6 Rohmodelle</span>
    <span class="legend-item"><span class="swatch" style="background: var(--precip); height: 8px; opacity: 0.5;"></span>Niederschlag (mm/h)</span>
  `;
  wireChartScrubber(
    chartMeta,
    document.getElementById("sterzing-scrub-readout"),
    document.getElementById("sterzing-model-strip"),
    document.getElementById("st-spread-hour-label"),
    modelsMeta,
    true
  );

  // 7-Tage-Liste
  document.getElementById("sterzing-daily").innerHTML = buildDailyLedgerHtml(st.daily_7d || [], false);

  // Stündliche Tabelle
  renderSterzingHourlyTable(h48, modelsMeta);

  // ML-Metriken
  const metrics = status.metrics || {};
  document.getElementById("ml-metrics-sub").textContent =
    status.evaluation_source === "live_37100MS"
      ? "Validierung auf echten Messwerten der Station 37100MS."
      : "Validierung auf Proxy-Historie (BETA – noch unter 120 Live-Paaren).";

  const metricRows = Object.keys(VAR_LABELS)
    .map((key) => {
      const m = metrics[key];
      if (!m) return "";
      const fbLabel = m.fallback_active
        ? `<span class="status-tag status-tag-danger">Fallback</span>`
        : `<span class="status-tag">aktiv</span>`;
      return `
        <tr>
          <th scope="row">${esc(VAR_LABELS[key])}</th>
          <td>${esc(fmtNum(m.ml_mae, 3))}</td>
          <td>${esc(fmtNum(m.baseline_mae, 3))}</td>
          <td>${esc(fmtNum(m.ml_rmse, 3))}</td>
          <td>${esc(fmtNum(m.baseline_rmse, 3))}</td>
          <td>${esc(fmtSigned(m.skill_pct, 1, "%"))}</td>
          <td>${fbLabel}</td>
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
          <th scope="col">Status</th>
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
  const h48 = rk.hourly_48h || [];
  const first = h48[0] || {};

  // Pflicht-Transparenz unverändert aus forecast.json
  const disclaimer =
    rk.disclaimer_de ||
    "Unkorrigierter Multi-Modell- und Höhenvergleich für die Bergstation Rosskopf (1.860 m). Keine eigene amtliche Ziel-Wetterstation am Standort – kein ML-Training.";
  document.getElementById("rosskopf-disclaimer-text").textContent = disclaimer;

  const temps = h48.map((h) => h.temp_c).filter((v) => v != null).map(Number);
  const snowSum48 = h48.reduce((acc, h) => acc + Number(h.snowfall_cm ?? 0), 0);
  const precipSum48 = h48.reduce((acc, h) => acc + Number(h.precip_mm ?? 0), 0);
  const maxWind = Math.max(0, ...h48.map((h) => Number(h.wind_speed_kmh ?? 0)));
  const maxGust = Math.max(0, ...h48.map((h) => Number(h.wind_gust_kmh ?? 0)));

  document.getElementById("rosskopf-main-temp").textContent = fmtNum(first.temp_c, 1, "°C");
  document.getElementById("rosskopf-main-meta").textContent =
    `Rohmodell-Median · Spanne ${fmtNum(first.temp_min_c, 1)}° bis ${fmtNum(first.temp_max_c, 1)}°`;

  const snowSentence =
    first.above_snowline === true
      ? `Die Bergstation liegt oberhalb der geschätzten Schneefallgrenze (~${fmtInt(first.snowline_m, "m")}).`
      : first.above_snowline === false
      ? `Die Bergstation liegt unterhalb der geschätzten Schneefallgrenze (~${fmtInt(first.snowline_m, "m")}).`
      : "";
  document.getElementById("rosskopf-dispatch").textContent =
    `Auf 1.860 m Höhe zeigen die sechs Rohmodelle in den nächsten 48 Stunden einen Median zwischen ${temps.length ? fmtNum(Math.min(...temps), 1, "°C") : "--"} und ${temps.length ? fmtNum(Math.max(...temps), 1, "°C") : "--"}. ${snowSentence}`;

  document.getElementById("rosskopf-compare-list").innerHTML = [
    telemetryRow("ΔT zum Talboden", fmtSigned(first.temp_diff_vs_sterzing_c, 1, "°C"), "+921 m Höhendifferenz"),
    telemetryRow("Schneefallgrenze", first.snowline_m != null ? `~${fmtInt(first.snowline_m, "m")}` : "--", first.freezing_level_m != null ? `Nullgradgrenze ${fmtInt(first.freezing_level_m, "m")}` : ""),
    telemetryRow("Neuschnee (48 h)", fmtNum(snowSum48, 1, "cm"), `Niederschlag ${fmtNum(precipSum48, 1, "mm")}`),
    telemetryRow("Höhenwind (48 h max)", `${fmtNum(maxWind, 0)} / ${fmtNum(maxGust, 0, "km/h")}`, "Mittelwind / Böenspitze"),
  ].join("");

  document.getElementById("rosskopf-elevation-svg").innerHTML = buildElevationProfileSvg(data, "rosskopf");
  document.getElementById("rosskopf-elevation-caption").textContent =
    "Unkorrigierter Höhenvergleich ohne eigene amtliche Bergstation. Maßgeblich ist die volle Breite der sechs Modelle.";

  document.getElementById("rosskopf-48h-strip").innerHTML = [
    metaStat("Median 48 h", temps.length ? `${fmtNum(Math.min(...temps), 1)}° / ${fmtNum(Math.max(...temps), 1)}°` : "--", "Min / Max"),
    metaStat("Neuschnee 48 h", fmtNum(snowSum48, 1, "cm"), `N: ${fmtNum(precipSum48, 1, "mm")}`),
    metaStat("ΔT Tal aktuell", fmtSigned(first.temp_diff_vs_sterzing_c, 1, "°C"), "vs. Sterzing"),
    metaStat("Böen max", fmtNum(maxGust, 0, "km/h"), `Mittel bis ${fmtNum(maxWind, 0, "km/h")}`),
  ].join("");

  const chartMeta = buildHourlySvg(h48, {
    chartId: "rosskopf-chart-svg",
    ariaLabel: "Interaktives 48-Stunden Multi-Modell-Diagramm für Rosskopf Bergstation (1.860 m)",
    primaryLabel: "Rosskopf Rohmodell-Median (1.860 m)",
    medianKey: null,
    activeIdx: activeRkHourIdx,
  });
  document.getElementById("rosskopf-chart").innerHTML = chartMeta.html;
  document.getElementById("rosskopf-chart-legend").innerHTML = `
    <span class="legend-item"><span class="swatch" style="background: var(--accent);"></span>Rohmodell-Median (1.860 m, kein ML)</span>
    <span class="legend-item"><span class="swatch swatch-band"></span>Spanne der 6 Rohmodelle</span>
    <span class="legend-item"><span class="swatch" style="background: var(--precip); height: 8px; opacity: 0.5;"></span>Niederschlag (mm/h)</span>
  `;
  wireChartScrubber(
    chartMeta,
    document.getElementById("rosskopf-scrub-readout"),
    document.getElementById("rosskopf-model-strip"),
    document.getElementById("rk-spread-hour-label"),
    modelsMeta,
    false
  );

  document.getElementById("rosskopf-daily").innerHTML = buildDailyLedgerHtml(rk.daily_7d || [], true);
  renderRosskopfHourlyTable(h48, modelsMeta);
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
      if (panel) panel.hidden = !isSelected;
    }
    if (focusTab) selectedTab.focus();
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
  const offlineTag = document.getElementById("offline-tag");
  const globalTag = document.getElementById("global-mode-tag");
  const updatedLine = document.getElementById("updated-line");
  const railRunInfo = document.getElementById("rail-run-info");

  errorEl.hidden = true;
  if (!currentData) loadingEl.hidden = false;

  try {
    const response = await fetch(DATA_URL, { cache: "no-cache" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} beim Laden von ${DATA_URL}`);
    }
    const fromCache = response.headers.get("X-From-SW-Cache") === "1";
    const data = await response.json();
    currentData = data;

    offlineTag.hidden = !(fromCache || !navigator.onLine);
    const runUtc = data.model_run_utc?.sterzing;
    railRunInfo.textContent = runUtc ? `LAUF ${runUtc.slice(11, 16)} UTC` : "LAUF --";
    updatedLine.textContent = `Stand ${fmtDateTimeLocal(data.generated_at_local)}`;

    const status = data.status || {};
    globalTag.hidden = false;
    if (status.fallback_active || status.ml_mode === "fallback") {
      globalTag.textContent = "FALLBACK";
      globalTag.className = "status-tag status-tag-danger";
    } else if (status.beta_badge || status.ml_mode === "beta") {
      globalTag.textContent = "BETA";
      globalTag.className = "status-tag status-tag-warn";
    } else {
      globalTag.textContent = "LIVE 37100MS";
      globalTag.className = "status-tag status-tag-accent";
    }

    renderSterzing(data);
    renderRosskopf(data);

    loadingEl.hidden = true;
    mainEl.hidden = false;
  } catch (err) {
    loadingEl.hidden = true;
    if (!currentData) mainEl.hidden = true;
    errorEl.hidden = false;
    errorEl.textContent = `Prognosedaten konnten nicht geladen werden: ${err.message}. Bitte prüfe die Internetverbindung oder ob docs/data/forecast.json vorhanden ist.`;
  }
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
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
      : "Einzelmodelle in Tabelle zeigen";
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
      : "Einzelmodelle in Tabelle zeigen";
    if (currentData) {
      renderRosskopfHourlyTable(
        currentData.locations.rosskopf.hourly_48h || [],
        currentData.models_meta || []
      );
    }
  });

  window.addEventListener("online", () => {
    document.getElementById("offline-tag").hidden = true;
  });
  window.addEventListener("offline", () => {
    document.getElementById("offline-tag").hidden = false;
  });

  loadForecast();
  registerServiceWorker();
}

init();
