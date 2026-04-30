# DroneTogs ZIP + Airport Lookup v2.4.1

Changes in this build:
- ZIP search still works as before.
- 4-character airport identifier search still works as before.
- Decode functions and decode output are unchanged.
- Airport city/state appears beside airport identifiers in METAR and TAF result cards.
- Server enriches METAR/TAF results from the NOAA/AWC station cache.
- High-volume improvements: bounded response cache increased, enriched station/weather cache added, duplicate same-location nearby requests are coalesced, stale-if-error NOAA cache behavior retained, and Render-safe cache headers are preserved.

Deploy on Render with:
- Environment: Node
- Build Command: npm install
- Start Command: npm start

Test after deploy:
- /health
- /api/test-weather
- /api/airport?icao=KJFK
- /api/nearby?lat=40.6413&lon=-73.7781&prefer=KJFK

Single Load Example update:
- Decoder Load Example now contains only the first METAR sample throughout the app.
- Removed the extra METAR/TAF example buttons and removed the TAF sample from the input placeholder.
- Debug pass: server syntax checked; client example wiring checked; ZIP package rebuilt for GitHub/Render.

Patch v2.4.2:
- TAF decoder field label now displays TAF FORECAST.
- CDATA wrappers are stripped from TAF\/METAR raw text before display and decoding.

Debug / optimization update v2.4.3:
- Server and client JavaScript syntax checks passed.
- Load Example remains limited to the first METAR only.
- TAF decoder output keeps the corrected TAF FORECAST label.
- CDATA cleanup remains active for TAF/METAR data.
- High-volume tuning: larger response cache and larger enriched weather cache.
- Decoder HTML sanitizer now preserves safe emphasis tags in decoded text instead of displaying literal <em> markup.
