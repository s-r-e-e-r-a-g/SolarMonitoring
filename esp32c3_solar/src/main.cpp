#include <Arduino.h>
#include <ESPmDNS.h>
#include <WiFi.h>

#include "cloud_upload.h"
#include "settings.h"
#include "solar_modbus.h"
#include "web_portal.h"

namespace {

constexpr const char* kApSsid = "SolarMonitor-Setup";
constexpr const char* kMdnsHost = "solar-monitor";

AppSettings cfg;
RuntimeStatus runtime_status;
unsigned long sta_disconnected_since_ms = 0;
unsigned long last_reconnect_try_ms = 0;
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

void recordLocalHistory(const SolarData& d) {
  LocalHistorySample s;
  s.uptime_s = millis() / 1000UL;
  s.ac_w = d.ac_w;
  s.pv1_w = d.pv1_w;
  s.grid_v = d.grid_v;
  s.daily_kwh = d.daily_kwh;
  s.temp_c = d.temp_c;
  runtime_status.history[runtime_status.history_head] = s;
  runtime_status.history_head = (runtime_status.history_head + 1) % kLocalHistoryCap;
  if (runtime_status.history_count < kLocalHistoryCap) {
    runtime_status.history_count++;
  }
}

void enqueueRetry(const SolarData& d) {
  const size_t tail = (runtime_status.retry_head + runtime_status.retry_count) % kRetryQueueCap;
  runtime_status.retry_queue[tail] = d;
  if (runtime_status.retry_count < kRetryQueueCap) {
    runtime_status.retry_count++;
  } else {
    // Overwrite oldest sample when queue is full.
    runtime_status.retry_head = (runtime_status.retry_head + 1) % kRetryQueueCap;
  }
}

void flushRetryQueue() {
  while (runtime_status.retry_count > 0 && WiFi.status() == WL_CONNECTED) {
    const SolarData& item = runtime_status.retry_queue[runtime_status.retry_head];
    int code = 0;
    if (!uploadSolarData(item, cfg.server_url, cfg.api_key, code)) {
      runtime_status.last_http_code = code;
      break;
    }
    runtime_status.retry_head = (runtime_status.retry_head + 1) % kRetryQueueCap;
    runtime_status.retry_count--;
    runtime_status.upload_ok_count++;
    runtime_status.last_http_code = code;
    runtime_status.cloud_ok = true;
    runtime_status.last_cloud_ok_ms = millis();
    runtime_status.last_render_touch_ms = millis();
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

void sendKeepAlive() {
  if (WiFi.status() != WL_CONNECTED) {
    return;
  }
  int code = 0;
  runtime_status.keepalive_ok = pingRenderHealth(cfg.server_url, code);
  runtime_status.last_keepalive_code = code;
  runtime_status.last_keepalive_ms = millis();
  runtime_status.last_render_touch_ms = millis();
  if (runtime_status.keepalive_ok) {
    runtime_status.keepalive_count++;
  }
}

void pollAndUpload() {
  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  flushRetryQueue();

  SolarData reading;
  if (!fetchSolarData(cfg.inverter_host.c_str(), cfg.inverter_port, cfg.inverter_slave, reading)) {
    runtime_status.poll_fail_count++;
    runtime_status.solar.valid = false;
    Serial.println("Inverter unreachable or sleeping (night mode).");
    return;
  }

  runtime_status.poll_ok_count++;
  runtime_status.last_inverter_ok_ms = millis();
  runtime_status.solar = reading;
  recordLocalHistory(reading);

  Serial.printf("SN=%s | %s | PV=%.1fV %.1fA | Grid=%.1fV %.2fHz | AC=%.1fW | Today=%.1fkWh | Total=%.1fkWh | %.1fC\n",
                reading.serial, solarStatusText(reading.status_code),
                reading.pv1_v, reading.pv1_a,
                reading.grid_v, reading.grid_hz,
                reading.ac_w, reading.daily_kwh, reading.total_kwh, reading.temp_c);

  int http_code = 0;
  runtime_status.cloud_ok = uploadSolarData(reading, cfg.server_url, cfg.api_key, http_code);
  runtime_status.last_http_code = http_code;
  if (runtime_status.cloud_ok) {
    runtime_status.upload_ok_count++;
    runtime_status.last_cloud_ok_ms = millis();
    runtime_status.last_render_touch_ms = millis();
    Serial.printf("Uploaded to Render (HTTP %d)\n", http_code);
  } else {
    runtime_status.upload_fail_count++;
    enqueueRetry(reading);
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

  initWebPortal(cfg, runtime_status, runtime_status.ap_active, pollAndUpload, sendKeepAlive);
  if (sta_ok) {
    pollAndUpload();
    // If inverter is asleep at boot, wake Render immediately so dashboard loads fast.
    if (!runtime_status.cloud_ok) {
      sendKeepAlive();
    }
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
      initWebPortal(cfg, runtime_status, true, pollAndUpload, sendKeepAlive);
    }
    if (cfg.wifi_ssid.length() > 0 && millis() - last_reconnect_try_ms >= 20000UL) {
      last_reconnect_try_ms = millis();
      WiFi.reconnect();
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

  // Keep Render awake when inverter is idle/sleeping (default every 10 min = 600s).
  const unsigned long keepalive_ms = cfg.keepalive_s * 1000UL;
  if (WiFi.status() == WL_CONNECTED &&
      millis() - runtime_status.last_render_touch_ms >= keepalive_ms) {
    sendKeepAlive();
  }

  delay(10);
}
