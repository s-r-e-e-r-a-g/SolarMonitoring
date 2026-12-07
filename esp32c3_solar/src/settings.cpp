#include "settings.h"

#include <Preferences.h>

#if __has_include("config.h")
#include "config.h"
#endif

#ifndef WIFI_SSID
#define WIFI_SSID "Sreeragam"
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD ""
#endif
#ifndef INVERTER_HOST
#define INVERTER_HOST "192.168.1.84"
#endif
#ifndef INVERTER_PORT
#define INVERTER_PORT 8899
#endif
#ifndef INVERTER_SLAVE
#define INVERTER_SLAVE 1
#endif
#ifndef POLL_INTERVAL_MS
#define POLL_INTERVAL_MS 15000UL
#endif
#ifndef KEEPALIVE_INTERVAL_S
#define KEEPALIVE_INTERVAL_S 600UL
#endif
#ifndef SERVER_INGEST_URL
#define SERVER_INGEST_URL "https://solar-monitoring-edss.onrender.com/api/ingest"
#endif
#ifndef INGEST_API_KEY
#define INGEST_API_KEY ""
#endif

namespace {

constexpr const char* kPrefsNamespace = "solar_cfg";

String defaultOrEmpty(const char* val, const char* placeholder) {
  if (val == nullptr || strcmp(val, placeholder) == 0) {
    return String("");
  }
  return String(val);
}

}  // namespace

void loadSettings(AppSettings& cfg) {
  Preferences prefs;
  prefs.begin(kPrefsNamespace, true);

  cfg.wifi_ssid = prefs.getString("ssid", defaultOrEmpty(WIFI_SSID, ""));
  cfg.wifi_pass = prefs.getString("pass", defaultOrEmpty(WIFI_PASSWORD, "YOUR_WIFI_PASSWORD"));
  cfg.inverter_host = prefs.getString("inv_host", INVERTER_HOST);
  cfg.inverter_port = prefs.getUShort("inv_port", INVERTER_PORT);
  cfg.inverter_slave = prefs.getUChar("inv_slave", INVERTER_SLAVE);
  cfg.poll_interval_s = prefs.getUInt("poll_s", POLL_INTERVAL_MS / 1000UL);
  cfg.keepalive_s = prefs.getUInt("ka_s", KEEPALIVE_INTERVAL_S);
  cfg.server_url = prefs.getString(
      "srv_url",
      defaultOrEmpty(SERVER_INGEST_URL, "https://YOUR-RENDER-APP.onrender.com/api/ingest"));
  cfg.api_key = prefs.getString("api_key", defaultOrEmpty(INGEST_API_KEY, "YOUR_INGEST_API_KEY"));

  prefs.end();

  if (cfg.poll_interval_s < 5) cfg.poll_interval_s = 5;
  if (cfg.poll_interval_s > 3600) cfg.poll_interval_s = 3600;
  if (cfg.keepalive_s < 60) cfg.keepalive_s = 60;
  if (cfg.keepalive_s > 1800) cfg.keepalive_s = 1800;
  if (cfg.inverter_port == 0) cfg.inverter_port = 8899;
  if (cfg.inverter_slave == 0) cfg.inverter_slave = 1;
}

void saveSettings(const AppSettings& cfg) {
  Preferences prefs;
  prefs.begin(kPrefsNamespace, false);

  prefs.putString("ssid", cfg.wifi_ssid);
  prefs.putString("pass", cfg.wifi_pass);
  prefs.putString("inv_host", cfg.inverter_host);
  prefs.putUShort("inv_port", cfg.inverter_port);
  prefs.putUChar("inv_slave", cfg.inverter_slave);
  prefs.putUInt("poll_s", cfg.poll_interval_s);
  prefs.putUInt("ka_s", cfg.keepalive_s);
  prefs.putString("srv_url", cfg.server_url);
  prefs.putString("api_key", cfg.api_key);

  prefs.end();
}

void clearSettings() {
  Preferences prefs;
  prefs.begin(kPrefsNamespace, false);
  prefs.clear();
  prefs.end();
}
