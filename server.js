// DroneTogs production-optimized server for Render/Node.
// Adds server-side caching, in-flight de-duplication, stale-if-error, and diagnostics.

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import { promisify } from 'util';

const gunzip = promisify(zlib.gunzip);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = process.env.PORT || 3000;

const APP_VERSION = '2.4.3-debug-high-volume';
const METAR_CACHE_URL = 'https://aviationweather.gov/data/cache/metars.cache.csv.gz';
const TAF_CACHE_URL = 'https://aviationweather.gov/data/cache/tafs.cache.xml.gz';
const STATIONS_CACHE_URL = 'https://aviationweather.gov/data/cache/stations.cache.xml.gz';

const TTL = {
  metarText: 60_000,
  metarParsed: 60_000,
  tafText: 10 * 60_000,
  tafParsed: 10 * 60_000,
  stale: 30 * 60_000,
  nearbyResponse: 30_000,
  stationsText: 24 * 60 * 60_000,
  stationsParsed: 24 * 60 * 60_000
};

const textCache = new Map();
const parsedCache = new Map();
const responseCache = new Map();
const stationIndexCache = new Map();
const enrichedCache = new Map();
const inFlight = new Map();
const MAX_RESPONSE_CACHE_ENTRIES = 5000;
const MAX_STATION_INDEX_ENTRIES = 8;
const MAX_ENRICHED_CACHE_ENTRIES = 6;

function nowIso() { return new Date().toISOString(); }
function toRad(d) { return d * Math.PI / 180; }
function num(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number.parseFloat(String(v).trim());
  return Number.isFinite(n) ? n : null;
}
function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function normalizeIcao(id = '') { return String(id).trim().toUpperCase(); }
function csvParse(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else {
      if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(v => String(v).trim() !== ''));
}
function xmlDecode(s = '') {
  return String(s)
    .replace(/^\s*<!\[CDATA\[/i, '')
    .replace(/\]\]>\s*$/i, '')
    .replace(/<!\[CDATA\[/gi, '')
    .replace(/\]\]>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}
function tag(block, name) {
  const re = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i');
  const m = block.match(re);
  return m ? xmlDecode(m[1].trim()) : '';
}
async function fetchWithTimeout(url, timeoutMs = 25_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: '*/*', 'User-Agent': 'DroneTogs production weather app contact: www.dronetogs.com' }
    });
    if (!r.ok) throw new Error(`NOAA HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    return (buf[0] === 0x1f && buf[1] === 0x8b) ? (await gunzip(buf)).toString('utf8') : buf.toString('utf8');
  } finally { clearTimeout(timer); }
}
async function getTextCached(key, url, ttlMs) {
  const hit = textCache.get(key);
  if (hit && hit.expires > Date.now()) return { text: hit.text, cache: 'fresh', fetchedAt: hit.fetchedAt };
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = (async () => {
    try {
      const text = await fetchWithTimeout(url);
      const fetchedAt = nowIso();
      textCache.set(key, { text, fetchedAt, expires: Date.now() + ttlMs, staleUntil: Date.now() + TTL.stale });
      return { text, cache: 'miss', fetchedAt };
    } catch (err) {
      const stale = textCache.get(key);
      if (stale && stale.staleUntil > Date.now()) return { text: stale.text, cache: 'stale-if-error', fetchedAt: stale.fetchedAt, warning: err.message };
      throw err;
    } finally { inFlight.delete(key); }
  })();
  inFlight.set(key, promise);
  return promise;
}
async function getParsedCached(key, ttlMs, parseFn, textKey, textUrl, textTtl) {
  const hit = parsedCache.get(key);
  if (hit && hit.expires > Date.now()) return { items: hit.items, cache: hit.cache || 'fresh', fetchedAt: hit.fetchedAt, parsedAt: hit.parsedAt };
  const data = await getTextCached(textKey, textUrl, textTtl);
  const items = parseFn(data.text);
  const parsedAt = nowIso();
  parsedCache.set(key, { items, cache: data.cache, fetchedAt: data.fetchedAt, parsedAt, expires: Date.now() + ttlMs });
  return { items, cache: data.cache, fetchedAt: data.fetchedAt, parsedAt };
}
function parseMetars(text) {
  const rows = csvParse(text);
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => String(h).trim());
  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const val = (r, ...names) => {
    for (const n of names) if (idx[n] !== undefined) return r[idx[n]] || '';
    return '';
  };
  const latestByStation = new Map();
  for (const r of rows.slice(1)) {
    const icaoId = normalizeIcao(val(r, 'station_id', 'icaoId'));
    const rawOb = val(r, 'raw_text', 'rawOb');
    const lat = num(val(r, 'latitude', 'lat'));
    const lon = num(val(r, 'longitude', 'lon'));
    if (!icaoId || !rawOb || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const cover = val(r, 'sky_cover');
    const base = num(val(r, 'cloud_base_ft_agl'));
    const clouds = cover ? [{ cover, base }] : [];
    const item = {
      icaoId,
      rawOb,
      reportTime: val(r, 'observation_time', 'reportTime'),
      lat,
      lon,
      temp: num(val(r, 'temp_c', 'temp')),
      dewp: num(val(r, 'dewpoint_c', 'dewp')),
      wdir: val(r, 'wind_dir_degrees', 'wdir'),
      wspd: num(val(r, 'wind_speed_kt', 'wspd')),
      wgst: num(val(r, 'wind_gust_kt', 'wgst')),
      visib: val(r, 'visibility_statute_mi', 'visib'),
      altim: val(r, 'altim_in_hg', 'altim'),
      clouds,
      fltCat: val(r, 'flight_category', 'fltCat'),
      name: ''
    };
    const prev = latestByStation.get(icaoId);
    if (!prev || String(item.reportTime) > String(prev.reportTime)) latestByStation.set(icaoId, item);
  }
  return [...latestByStation.values()];
}
function parseTafs(text) {
  const blocks = [...text.matchAll(/<TAF>([\s\S]*?)<\/TAF>/gi)].map(m => m[1]);
  const latestByStation = new Map();
  for (const b of blocks) {
    const icaoId = normalizeIcao(tag(b, 'station_id'));
    const rawTAF = tag(b, 'raw_text');
    const lat = num(tag(b, 'latitude'));
    const lon = num(tag(b, 'longitude'));
    if (!icaoId || !rawTAF || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const item = { icaoId, rawTAF, reportTime: tag(b, 'issue_time'), validTimeFrom: tag(b, 'valid_time_from'), validTimeTo: tag(b, 'valid_time_to'), lat, lon, name: '' };
    const prev = latestByStation.get(icaoId);
    if (!prev || String(item.reportTime) > String(prev.reportTime)) latestByStation.set(icaoId, item);
  }
  return [...latestByStation.values()];
}
function parseStations(text) {
  const blocks = [...text.matchAll(/<Station>([\s\S]*?)<\/Station>/gi)].map(m => m[1]);
  const byId = new Map();
  for (const b of blocks) {
    const icaoId = normalizeIcao(tag(b, 'station_id'));
    if (!/^[A-Z0-9]{4}$/.test(icaoId)) continue;
    const site = tag(b, 'site') || tag(b, 'name');
    const city = tag(b, 'city');
    const state = tag(b, 'state');
    const country = tag(b, 'country');
    const lat = num(tag(b, 'latitude'));
    const lon = num(tag(b, 'longitude'));
    const cityState = [city, state].filter(Boolean).join(', ');
    const displayName = cityState || [site, state || country].filter(Boolean).join(', ');
    byId.set(icaoId, { icaoId, site, city, state, country, cityState, displayName, lat, lon });
  }
  return byId;
}
function applyStationInfo(items = [], stationMap = new Map()) {
  return items.map(item => {
    const info = stationMap.get(item.icaoId);
    if (!info) return item;
    return { ...item, name: info.displayName || item.name || '', site: info.site || item.site || '', city: info.city || item.city || '', state: info.state || item.state || '', country: info.country || item.country || '', cityState: info.cityState || item.cityState || '', lat: Number.isFinite(item.lat) ? item.lat : info.lat, lon: Number.isFinite(item.lon) ? item.lon : info.lon };
  });
}
async function getMetars() { return getParsedCached('metars:parsed', TTL.metarParsed, parseMetars, 'metars:text', METAR_CACHE_URL, TTL.metarText); }
async function getTafs() { return getParsedCached('tafs:parsed', TTL.tafParsed, parseTafs, 'tafs:text', TAF_CACHE_URL, TTL.tafText); }
async function getStations() { return getParsedCached('stations:parsed', TTL.stationsParsed, parseStations, 'stations:text', STATIONS_CACHE_URL, TTL.stationsText); }
function getFlightCategoryScore(cat = '') {
  switch (String(cat).toUpperCase()) { case 'LIFR': return 0; case 'IFR': return 1; case 'MVFR': return 2; case 'VFR': return 3; default: return 4; }
}
function rankedNearest(items, lat, lon, limit, options = {}) {
  const maxMiles = options.maxMiles ?? 900;
  const preferIcaos = options.preferIcaos || new Set();
  const type = options.type || 'metar';
  return items.map(item => {
      const dist = haversineMi(lat, lon, item.lat, item.lon);
      const crossProductBonus = preferIcaos.has(item.icaoId) ? -8 : 0;
      const categoryTie = type === 'metar' ? getFlightCategoryScore(item.fltCat) * 0.01 : 0;
      return { ...item, _dist: dist, _rank: dist + crossProductBonus + categoryTie };
    })
    .filter(item => item._dist <= maxMiles)
    .sort((a, b) => a._rank - b._rank || a._dist - b._dist || a.icaoId.localeCompare(b.icaoId))
    .slice(0, limit);
}
function roundCoord(n) { return Math.round(n * 1000) / 1000; }
function responseCacheKey(lat, lon, metars, tafs, prefer = '') { return `nearby:${roundCoord(lat)},${roundCoord(lon)}:${metars}:${tafs}:${normalizeIcao(prefer)}`; }
function trimMap(map, maxEntries) { while (map.size > maxEntries) map.delete(map.keys().next().value); }

async function getEnrichedWeatherData() {
  const [mData, tData, sData] = await Promise.all([getMetars(), getTafs(), getStations()]);
  const key = `${mData.fetchedAt}|${tData.fetchedAt}|${sData.fetchedAt}|${mData.items.length}|${tData.items.length}|${sData.items.size}`;
  const hit = enrichedCache.get(key);
  if (hit) return hit;
  const data = {
    key,
    metars: applyStationInfo(mData.items, sData.items),
    tafs: applyStationInfo(tData.items, sData.items),
    cache: { metars: mData.cache, tafs: tData.cache, stations: sData.cache },
    sourceUpdatedAt: { metars: mData.fetchedAt, tafs: tData.fetchedAt, stations: sData.fetchedAt },
    parsedAt: { metars: mData.parsedAt, tafs: tData.parsedAt, stations: sData.parsedAt }
  };
  enrichedCache.set(key, data);
  trimMap(enrichedCache, MAX_ENRICHED_CACHE_ENTRIES);
  return data;
}

function buildStationIndex(metars = [], tafs = [], cacheKey = 'default') {
  const hit = stationIndexCache.get(cacheKey);
  if (hit) return hit;
  const byId = new Map();
  for (const m of metars) {
    if (!m || !m.icaoId) continue;
    byId.set(m.icaoId, { ...(byId.get(m.icaoId) || {}), metar: m });
  }
  for (const t of tafs) {
    if (!t || !t.icaoId) continue;
    byId.set(t.icaoId, { ...(byId.get(t.icaoId) || {}), taf: t });
  }
  stationIndexCache.set(cacheKey, byId);
  trimMap(stationIndexCache, MAX_STATION_INDEX_ENTRIES);
  return byId;
}
function findStationByIcao(icao, metars = [], tafs = [], cacheKey = 'default') {
  const id = normalizeIcao(icao);
  if (!/^[A-Z0-9]{4}$/.test(id)) return null;
  const record = buildStationIndex(metars, tafs, cacheKey).get(id);
  if (!record) return null;
  const metar = record.metar || null;
  const taf = record.taf || null;
  const station = metar || taf;
  if (!station || !Number.isFinite(station.lat) || !Number.isFinite(station.lon)) return null;
  return {
    icaoId: id,
    name: station.name || station.cityState || station.site || '',
    site: station.site || '',
    city: station.city || '',
    state: station.state || '',
    country: station.country || '',
    cityState: station.cityState || '',
    lat: station.lat,
    lon: station.lon,
    hasMetar: Boolean(metar),
    hasTaf: Boolean(taf),
    metar: metar ? { rawOb: metar.rawOb, reportTime: metar.reportTime, fltCat: metar.fltCat } : null,
    taf: taf ? { rawTAF: taf.rawTAF, reportTime: taf.reportTime } : null
  };
}
app.disable('x-powered-by');
app.set('etag', 'strong');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
  next();
});
app.use('/api', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.get('/health', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json({ ok: true, version: APP_VERSION, time: nowIso() }); });

app.get('/api/test-weather', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const [m, t] = await Promise.all([getMetars(), getTafs()]);
    res.json({ ok: true, version: APP_VERSION, counts: { metars: m.items.length, tafs: t.items.length }, cache: { metars: m.cache, tafs: t.cache }, fetchedAt: { metars: m.fetchedAt, tafs: t.fetchedAt }, parsedAt: { metars: m.parsedAt, tafs: t.parsedAt } });
  } catch (err) { res.status(502).json({ ok: false, error: err.message || 'Weather test failed' }); }
});


app.get('/api/airport', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
  const icao = normalizeIcao(req.query.icao);
  if (!/^[A-Z0-9]{4}$/.test(icao)) return res.status(400).json({ error: 'Missing or invalid 4-character airport identifier' });
  try {
    const wx = await getEnrichedWeatherData();
    const station = findStationByIcao(icao, wx.metars, wx.tafs, wx.key);
    if (!station) return res.status(404).json({ error: `Airport ${icao} not found in current NOAA METAR/TAF cache` });
    return res.json({ ok: true, version: APP_VERSION, ...station, generatedAt: nowIso(), cache: wx.cache, sourceUpdatedAt: wx.sourceUpdatedAt });
  } catch (err) {
    return res.status(502).json({ error: err?.message || 'Unable to fetch NOAA cache files' });
  }
});

app.get('/api/nearby', async (req, res) => {
  const lat = Number.parseFloat(req.query.lat);
  const lon = Number.parseFloat(req.query.lon);
  const metarLimit = Math.min(Math.max(Number.parseInt(req.query.metars || '5', 10) || 5, 1), 10);
  const tafLimit = Math.min(Math.max(Number.parseInt(req.query.tafs || '5', 10) || 5, 1), 10);
  const prefer = normalizeIcao(req.query.prefer || '');
  const preferSet = /^[A-Z0-9]{4}$/.test(prefer) ? new Set([prefer]) : new Set();
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'Missing or invalid lat/lon' });
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return res.status(400).json({ error: 'lat/lon out of range' });
  const key = responseCacheKey(lat, lon, metarLimit, tafLimit, prefer);
  const cached = responseCache.get(key);
  if (cached && cached.expires > Date.now()) {
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.setHeader('X-DroneTogs-Cache', 'nearby-hit');
    return res.json(cached.body);
  }
  const responseFlightKey = `response:${key}`;
  try {
    if (inFlight.has(responseFlightKey)) {
      const body = await inFlight.get(responseFlightKey);
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      res.setHeader('X-DroneTogs-Cache', 'nearby-coalesced');
      return res.json(body);
    }
    const promise = (async () => {
      const wx = await getEnrichedWeatherData();
      const metarIcaos = new Set(wx.metars.map(m => m.icaoId));
      const tafIcaos = new Set(wx.tafs.map(t => t.icaoId));
      const metars = rankedNearest(wx.metars, lat, lon, metarLimit, { maxMiles: 750, preferIcaos: new Set([...tafIcaos, ...preferSet]), type: 'metar' });
      const tafs = rankedNearest(wx.tafs, lat, lon, tafLimit, { maxMiles: 1000, preferIcaos: new Set([...metarIcaos, ...preferSet]), type: 'taf' });
      const body = { ok: true, version: APP_VERSION, query: { lat, lon, metars: metarLimit, tafs: tafLimit, prefer: prefer || undefined }, generatedAt: nowIso(), cache: wx.cache, sourceUpdatedAt: wx.sourceUpdatedAt, metars, tafs };
      responseCache.set(key, { body, expires: Date.now() + TTL.nearbyResponse });
      trimMap(responseCache, MAX_RESPONSE_CACHE_ENTRIES);
      return body;
    })();
    inFlight.set(responseFlightKey, promise);
    const body = await promise;
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.setHeader('X-DroneTogs-Cache', 'nearby-miss');
    return res.json(body);
  } catch (err) { return res.status(502).json({ error: err?.message || 'Unable to fetch NOAA cache files' }); }
  finally { inFlight.delete(responseFlightKey); }
});

app.get('/api/weather', async (req, res) => {
  const raw = req.query.url;
  if (!raw) return res.status(400).send('Missing url parameter');
  let target;
  try {
    target = new URL(Array.isArray(raw) ? raw[0] : raw);
    if (target.protocol !== 'https:') throw new Error('Only HTTPS is allowed');
    if (target.hostname !== 'aviationweather.gov') throw new Error('Only aviationweather.gov allowed');
    if (!target.pathname.startsWith('/api/data/')) throw new Error('Only /api/data endpoints are allowed');
  } catch (err) { return res.status(400).send(err.message || 'Invalid url parameter'); }
  try {
    const text = await fetchWithTimeout(target.toString(), 12_000);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', target.pathname.includes('/taf') ? 'public, max-age=900' : 'public, max-age=180');
    return res.status(200).send(text);
  } catch (err) { return res.status(502).send(err?.message || 'Weather proxy failed'); }
});

app.use(express.static(__dirname, { extensions: ['html'], maxAge: '1h', setHeaders(res, filePath) { if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'public, max-age=60'); } }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => {
  console.log(`DroneTogs ${APP_VERSION} running on port ${PORT}`);
  console.log('Health: /health');
  console.log('Weather test: /api/test-weather');
  console.log('Nearby test: /api/nearby?lat=40.6413&lon=-73.7781');
});
