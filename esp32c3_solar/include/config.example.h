#pragma once

// --- Home 2.4 GHz Wi-Fi Credentials ---
#define WIFI_SSID       "Sreeragam"
#define WIFI_PASSWORD   "YOUR_WIFI_PASSWORD"

// --- Solar Inverter Wi-Fi Bridge (reserve static DHCP IP on router) ---
#define INVERTER_HOST   "192.168.1.84"
#define INVERTER_PORT   8899
#define INVERTER_SLAVE  1

// Polling & upload interval in milliseconds
#define POLL_INTERVAL_MS 15000UL

// --- Render Server Ingest Endpoint ---
// Replace with your deployed Render URL, e.g. "https://your-app.onrender.com/api/ingest"
#define SERVER_INGEST_URL "https://YOUR-RENDER-APP.onrender.com/api/ingest"
// Must match INGEST_API_KEY in Render Environment Variables (leave "" if disabled)
#define INGEST_API_KEY    "YOUR_INGEST_API_KEY"
