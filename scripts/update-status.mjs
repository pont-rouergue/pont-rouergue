const LAT = 44.8119, LON = -0.0376; // La Réole (Gironde)
const THRESHOLD = 5.0;
const HOURS = 48;

const SOURCES = [
  { name: "Mairie de La Réole", url: "https://www.lareole.fr/fermeture-du-pont-du-rouergue-2/" },
  { name: "Département de la Gironde (Inforoutes)", url: "https://www.gironde.fr/deplacements/inforoutes" },
  { name: "Intramuros La Réole", url: "https://www.intramuros.org/la-reole/actualites" },
];

async function fetchText(url) {
  const r = await fetch(url, { headers: { "user-agent": "pont-rouergue-status/1.0" } });
  if (!r.ok) throw new Error(url + " → HTTP " + r.status);
  return r.text();
}

function stripHtml(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&eacute;/g, "é").replace(/&egrave;/g, "è")
    .replace(/&ocirc;/g, "ô").replace(/&rsquo;|&#8217;/g, "'").replace(/&[^;\s]+;/g, " ")
    .replace(/\s+/g, " ");
}

// Détecte des annonces de fermeture datées du type :
// "fermé du mardi 12 novembre 2024 à 22h au samedi 16 novembre 2024 à 12h"
const RANGE_RE = /ferm(?:é|e|ture)[^.]{0,120}?du\s+(\w+\s+\d{1,2}\s+\w+\s+\d{4})\s*(?:à\s+(\d{1,2})\s*h(?:\s*(\d{2}))?)?[^.]{0,40}?au\s+(\w+\s+\d{1,2}\s+\w+\s+\d{4})\s*(?:à\s+(\d{1,2})\s*h(?:\s*(\d{2}))?)?/i;
const MONTHS = { janvier: 0, février: 1, fevrier: 1, mars: 2, avril: 3, mai: 4, juin: 5, juillet: 6, août: 7, aout: 7, septembre: 8, octobre: 9, novembre: 10, décembre: 11, decembre: 11 };

function parseFrDate(s, h, m) {
  const p = s.trim().split(/\s+/);
  const d = new Date(Date.UTC(+p[2], MONTHS[p[1].toLowerCase()] ?? 0, +p[0], +(h ?? 0), +(m ?? 0)));
  return isNaN(d) ? null : d;
}

function detectOfficialClosures(texts) {
  const found = [];
  for (const { name, url, text } of texts) {
    for (const m of text.matchAll(new RegExp(RANGE_RE.source, "gi"))) {
      const start = parseFrDate(m[1], m[2], m[3]);
      const end = parseFrDate(m[4], m[5], m[6]);
      if (start && end && end > start) found.push({ source: name, url, start: start.toISOString(), end: end.toISOString() });
    }
  }
  // dédoublonne
  const seen = new Set();
  return found.filter(c => { const k = c.start + "|" + c.end; if (seen.has(k)) return false; seen.add(k); return true; });
}

function closureWindowsFromWeather(hourly, now) {
  const { time, apparent_temperature: t } = hourly;
  const i0 = Math.max(0, time.findIndex(x => new Date(x) > now) - 1);
  const windows = []; let w = null;
  for (let i = i0; i < Math.min(i0 + HOURS, time.length); i++) {
    if (t[i] <= THRESHOLD) {
      if (!w) { const s = new Date(time[i]); w = { start: s.toISOString(), end: null, min: t[i] }; }
      w.min = Math.min(w.min, t[i]);
      const e = new Date(time[i]); e.setHours(e.getHours() + 1); w.end = e.toISOString();
    } else if (w) { windows.push(w); w = null; }
  }
  if (w) windows.push(w);
  return { windows, currentTemp: t[i0], i0 };
}

const now = new Date();
const out = { updatedAt: now.toISOString(), bridge: "Pont du Rouergue, La Réole (Gironde)" };

let weatherOk = false, announcementsOk = false, weather = null, official = [];

try {
  const api = await (await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&hourly=apparent_temperature&forecast_days=3&timezone=Europe/Paris`
  )).json();
  weather = closureWindowsFromWeather(api.hourly, now);
  weatherOk = true;
} catch (e) { console.error("Météo indisponible:", e.message); }

try {
  const texts = await Promise.allSettled(SOURCES.map(async s => ({ ...s, text: stripHtml(await fetchText(s.url)) })));
  official = detectOfficialClosures(texts.filter(r => r.status === "fulfilled").map(r => r.value));
  texts.filter(r => r.status === "rejected").forEach(r => console.error("Source indisponible:", r.reason.message));
  announcementsOk = official.length > 0;
} catch (e) { console.error("Annonces indisponibles:", e.message); }

// État actuel : une annonce officielle en cours prime sur la météo
const activeOfficial = official.find(c => new Date(c.start) <= now && now < new Date(c.end));
let status, statusSource;
if (activeOfficial) { status = "closed"; statusSource = "annonce officielle (" + activeOfficial.source + ")"; }
else if (weatherOk) { status = weather.currentTemp <= THRESHOLD ? "likely_closed" : "open"; statusSource = "règle météo (≤ 5 °C)"; }
else { status = "unknown"; statusSource = "données indisponibles"; }

out.status = status;
out.statusSource = statusSource;
out.rule = "Fermeture possible si température annoncée ≤ 5 °C (consigne Département de la Gironde). Voitures : fermé depuis le 13/08/2021.";
out.current = weatherOk ? { apparentTemperatureC: weather.currentTemp } : null;
out.predictedClosures = weatherOk ? weather.windows : [];
out.officialClosures = official;
out.sources = {
  weather: "https://open-meteo.com",
  announcements: announcementsOk ? "OK" : "aucune annonce détectée",
  monitored: SOURCES,
};

await (await import("node:fs/promises")).writeFile("status.json", JSON.stringify(out, null, 2));
console.log("status.json écrit :", status, "| prévisions météo:", out.predictedClosures.length, "| annonces officielles:", official.length);

