#include <Arduino.h>
#include <ESPmDNS.h>
#include <WiFi.h>
#include <time.h>

#include "cloud_upload.h"
#include "offline_queue.h"
#include "settings.h"
#include "solar_modbus.h"
#include "web_portal.h"

namespace {

constexpr const char* kApSsid = "SolarMonitor-Setup";
constexpr const char* kMdnsHost = "solar-monitor";

constexpr unsigned long kDiscoveryCooldownMs = 600000UL;
constexpr uint8_t kFailsBeforeDiscovery = 3;
constexpr size_t kFlushBatchSize = 10;
constexpr uint8_t kMaxBatchesPerPoll = 3;

AppSettings cfg;
RuntimeStatus runtime_status;
unsigned long sta_disconnected_since_ms = 0;
unsigned long last_reconnect_try_ms = 0;
unsigned long last_discovery_ms = 0;
uint8_t consecutive_poll_fails = 0;
bool mdns_started = false;
bool ntp_started = false;

uint32_t currentEpochSec() {
  const time_t now = time(nullptr);
  const bool synced = now > 1700000000L;
  runtime_status.ntp_synced = synced;
  return synced ? static_cast<uint32_t>(now) : 0UL;
}

void ensureNtpStarted() {
  if (ntp_started || WiFi.status() != WL_CONNECTED) {
    return;
  }
  configTime(0, 0, "pool.ntp.org", "time.nist.gov", "in.pool.ntp.org");
  ntp_started = true;
}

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
  ensureNtpStarted();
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
  if (pushOfflineReading(d)) {
    runtime_status.retry_count = offlineQueueCount();
  }
}

void flushRetryQueue() {
  uint8_t batches = 0;
  SolarData batch[kFlushBatchSize];
  while (offlineQueueCount() > 0 && WiFi.status() == WL_CONNECTED && batches < kMaxBatchesPerPoll) {
    const size_t count = peekOfflineBatch(batch, kFlushBatchSize);
    if (count == 0) {
      break;
    }
    int code = 0;
    size_t sent = 0;
    if (uploadSolarBatch(batch, count, cfg.server_url, cfg.api_key, code)) {
      sent = count;
    } else if (code == 404 && uploadSolarData(batch[0], cfg.server_url, cfg.api_key, code)) {
      sent = 1;
    } else {
      runtime_status.last_http_code = code;
      break;
    }

    popOfflineBatch(sent);
    runtime_status.retry_count = offlineQueueCount();
    runtime_status.upload_ok_count += sent;
    runtime_status.last_http_code = code;
    runtime_status.cloud_ok = true;
    runtime_status.last_cloud_ok_ms = millis();
    runtime_status.last_render_touch_ms = millis();
    batches++;
    Serial.printf("Flushed %u queued readings (%u remaining)\n",
                  static_cast<unsigned int>(sent),
                  static_cast<unsigned int>(runtime_status.retry_count));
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

void servicePortalTick() {
  handleWebPortal(runtime_status.ap_active);
}

void pollAndUpload(bool allow_discovery) {
  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  flushRetryQueue();

  SolarData reading;
  bool got_data = fetchSolarData(cfg.inverter_host.c_str(), cfg.inverter_port, cfg.inverter_slave, reading);
  if (!got_data) {
    consecutive_poll_fails++;
    const bool boot_or_threshold =
        (last_discovery_ms == 0 && consecutive_poll_fails >= 1) ||
        (consecutive_poll_fails >= kFailsBeforeDiscovery &&
         millis() - last_discovery_ms >= kDiscoveryCooldownMs);

    if (allow_discovery && boot_or_threshold) {
      last_discovery_ms = millis();
      Serial.printf("Inverter %s unreachable; scanning subnet for port %u...\n",
                    cfg.inverter_host.c_str(), cfg.inverter_port);
      String found_host;
      if (discoverInverterHost(cfg.inverter_port, cfg.inverter_slave, cfg.inverter_host,
                               found_host, reading, servicePortalTick)) {
        cfg.inverter_host = found_host;
        saveSettings(cfg);
        got_data = true;
        Serial.printf("Auto-discovered inverter at %s:%u (saved to NVS)\n",
                      cfg.inverter_host.c_str(), cfg.inverter_port);
      }
    }
  }

  if (!got_data) {
    runtime_status.poll_fail_count++;
    runtime_status.solar.valid = false;
    Serial.println("Inverter unreachable or sleeping (night mode).");
    return;
  }

  reading.ts = currentEpochSec();
  consecutive_poll_fails = 0;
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

void pollFromWeb() {
  pollAndUpload(false);
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(800);

  loadSettings(cfg);
  initOfflineQueue();
  runtime_status.retry_count = offlineQueueCount();
  const bool sta_ok = connectSta();
  if (!sta_ok) {
    startSetupAp();
  }

  initWebPortal(cfg, runtime_status, runtime_status.ap_active, pollFromWeb, sendKeepAlive);
  if (sta_ok) {
    pollAndUpload(true);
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
      initWebPortal(cfg, runtime_status, true, pollFromWeb, sendKeepAlive);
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
    pollAndUpload(true);
  }

  // Keep Render awake when inverter is idle/sleeping (default every 10 min = 600s).
  const unsigned long keepalive_ms = cfg.keepalive_s * 1000UL;
  if (WiFi.status() == WL_CONNECTED &&
      millis() - runtime_status.last_render_touch_ms >= keepalive_ms) {
    sendKeepAlive();
  }

  delay(10);
}
