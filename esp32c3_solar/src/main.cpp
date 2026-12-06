#include <Arduino.h>
#include <ESPmDNS.h>
#include <WiFi.h>

#include "cloud_upload.h"
#include "settings.h"
#include "solar_modbus.h"
#include "web_portal.h"

namespace {

constexpr const char* kApSsid = "SolarMonitor-Setup";
constexpr const char* kMdnsHost = "solar";

AppSettings cfg;
RuntimeStatus runtime_status;
unsigned long sta_disconnected_since_ms = 0;
bool mdns_started = false;

void startMdnsIfReady() {
  if (mdns_started || WiFi.status() != WL_CONNECTED) {
    return;
  }
  if (MDNS.begin(kMdnsHost)) {
    MDNS.addService("http", "tcp", 80);
    mdns_started = true;
    Serial.printf("mDNS active: http://%s.local/  Setup: http://%s.local/setup\n",
                  kMdnsHost, kMdnsHost);
  }
}

bool connectSta() {
  if (cfg.wifi_ssid.length() == 0) {
    return false;
  }
  Serial.printf("Connecting to Wi-Fi '%s'...\n", cfg.wifi_ssid.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.setHostname(kMdnsHost);
  WiFi.begin(cfg.wifi_ssid.c_str(), cfg.wifi_pass.c_str());

  const unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 14000UL) {
    delay(250);
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("Wi-Fi connected! Dashboard: http://%s/  Setup: http://%s/setup\n",
                  WiFi.localIP().toString().c_str(),
                  WiFi.localIP().toString().c_str());
    startMdnsIfReady();
    return true;
  }
  Serial.println("Wi-Fi connection failed.");
  return false;
}

void startSetupAp() {
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(kApSsid);
  runtime_status.ap_active = true;
  Serial.printf("Setup AP started: SSID='%s' -> http://%s/setup\n",
                kApSsid, WiFi.softAPIP().toString().c_str());
}

void pollAndUpload() {
  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  SolarData reading;
  if (!fetchSolarData(cfg.inverter_host.c_str(), cfg.inverter_port, cfg.inverter_slave, reading)) {
    Serial.println("Inverter unreachable or sleeping (night mode).");
    runtime_status.solar.valid = false;
    return;
  }

  runtime_status.solar = reading;
  Serial.printf("SN=%s | %s | PV=%.1fV %.1fA | Grid=%.1fV %.2fHz | AC=%.1fW | Today=%.1fkWh | Total=%.1fkWh | %.1fC\n",
                reading.serial, solarStatusText(reading.status_code),
                reading.pv1_v, reading.pv1_a,
                reading.grid_v, reading.grid_hz,
                reading.ac_w, reading.daily_kwh, reading.total_kwh, reading.temp_c);

  int http_code = 0;
  runtime_status.cloud_ok = uploadSolarData(reading, cfg.server_url, cfg.api_key, http_code);
  runtime_status.last_http_code = http_code;
  if (runtime_status.cloud_ok) {
    runtime_status.last_cloud_ok_ms = millis();
    Serial.printf("Uploaded to Render (HTTP %d)\n", http_code);
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(800);

  loadSettings(cfg);
  const bool sta_ok = connectSta();
  if (!sta_ok) {
    startSetupAp();
  }

  initWebPortal(cfg, runtime_status, runtime_status.ap_active);
  if (sta_ok) {
    pollAndUpload();
  }
  runtime_status.last_poll_ms = millis();
}

void loop() {
  handleWebPortal(runtime_status.ap_active);

  if (WiFi.status() != WL_CONNECTED) {
    if (sta_disconnected_since_ms == 0) {
      sta_disconnected_since_ms = millis();
    } else if (!runtime_status.ap_active && millis() - sta_disconnected_since_ms > 60000UL) {
      // Re-enable setup AP if home Wi-Fi stays down for 60s so user is never locked out.
      startSetupAp();
      initWebPortal(cfg, runtime_status, true);
    }
  } else {
    sta_disconnected_since_ms = 0;
    startMdnsIfReady();
  }

  const unsigned long interval_ms = cfg.poll_interval_s * 1000UL;
  if (millis() - runtime_status.last_poll_ms >= interval_ms) {
    runtime_status.last_poll_ms = millis();
    pollAndUpload();
  }
  delay(10);
}
