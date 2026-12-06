#include <Arduino.h>
#include <WebServer.h>
#include <WiFi.h>

#include "cloud_upload.h"
#include "config.h"
#include "solar_modbus.h"

namespace {

WebServer server(80);
SolarData latest_data;
unsigned long last_poll_ms = 0;
unsigned long last_upload_ok_ms = 0;
bool last_upload_ok = false;

void ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) {
    return;
  }
  Serial.printf("Connecting to Wi-Fi '%s'...\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  const unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000UL) {
    delay(250);
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("Wi-Fi connected. ESP32-C3 IP: %s\n",
                  WiFi.localIP().toString().c_str());
  } else {
    Serial.println("Wi-Fi connect timed out; will retry.");
  }
}

String buildJsonPayload() {
  char buf[384];
  snprintf(buf, sizeof(buf),
           "{\"valid\":%s,\"serial\":\"%s\",\"status\":\"%s\","
           "\"pv1_v\":%.1f,\"pv1_a\":%.1f,\"pv1_w\":%.1f,"
           "\"grid_v\":%.1f,\"grid_a\":%.1f,\"grid_hz\":%.2f,"
           "\"ac_w\":%.1f,\"daily_kwh\":%.1f,\"total_kwh\":%.1f,"
           "\"temp_c\":%.1f,\"cloud_ok\":%s}",
           latest_data.valid ? "true" : "false",
           latest_data.serial,
           solarStatusText(latest_data.status_code),
           latest_data.pv1_v, latest_data.pv1_a, latest_data.pv1_w,
           latest_data.grid_v, latest_data.grid_a, latest_data.grid_hz,
           latest_data.ac_w, latest_data.daily_kwh, latest_data.total_kwh,
           latest_data.temp_c,
           last_upload_ok ? "true" : "false");
  return String(buf);
}

void handleRoot() {
  char html[900];
  snprintf(html, sizeof(html),
           "<!doctype html><html><head><meta charset='utf-8'>"
           "<meta name='viewport' content='width=device-width,initial-scale=1'>"
           "<meta http-equiv='refresh' content='10'>"
           "<title>UTL Solar Monitor</title>"
           "<style>body{font-family:sans-serif;max-width:520px;margin:24px auto;padding:0 16px}"
           "table{width:100%%;border-collapse:collapse}td{padding:8px;border-bottom:1px solid #ddd}"
           "td:last-child{text-align:right;font-weight:bold}</style></head><body>"
           "<h2>UTL GT-4-GXS1 (%s)</h2>"
           "<table>"
           "<tr><td>Status</td><td>%s</td></tr>"
           "<tr><td>AC Output</td><td>%.1f W</td></tr>"
           "<tr><td>PV1 Input</td><td>%.1f V / %.1f A (%.1f W)</td></tr>"
           "<tr><td>Grid</td><td>%.1f V / %.1f A / %.2f Hz</td></tr>"
           "<tr><td>Today</td><td>%.1f kWh</td></tr>"
           "<tr><td>Total</td><td>%.1f kWh</td></tr>"
           "<tr><td>Temperature</td><td>%.1f &deg;C</td></tr>"
           "<tr><td>Cloud Sync</td><td>%s</td></tr>"
           "</table></body></html>",
           latest_data.valid ? latest_data.serial : "offline/night",
           latest_data.valid ? solarStatusText(latest_data.status_code) : "Unreachable",
           latest_data.ac_w,
           latest_data.pv1_v, latest_data.pv1_a, latest_data.pv1_w,
           latest_data.grid_v, latest_data.grid_a, latest_data.grid_hz,
           latest_data.daily_kwh, latest_data.total_kwh, latest_data.temp_c,
           last_upload_ok ? "OK" : "Pending/Error");
  server.send(200, "text/html", html);
}

void pollAndUpload() {
  SolarData reading;
  if (!fetchSolarData(INVERTER_HOST, INVERTER_PORT, INVERTER_SLAVE, reading)) {
    Serial.println("Inverter unreachable or sleeping (night mode).");
    latest_data.valid = false;
    return;
  }

  latest_data = reading;
  Serial.printf("SN=%s | %s | PV=%.1fV %.1fA | Grid=%.1fV %.2fHz | AC=%.1fW | Today=%.1fkWh | Total=%.1fkWh | %.1fC\n",
                reading.serial, solarStatusText(reading.status_code),
                reading.pv1_v, reading.pv1_a,
                reading.grid_v, reading.grid_hz,
                reading.ac_w, reading.daily_kwh, reading.total_kwh, reading.temp_c);

  last_upload_ok = uploadSolarData(reading);
  if (last_upload_ok) {
    last_upload_ok_ms = millis();
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(500);
  ensureWifiConnected();

  server.on("/", handleRoot);
  server.on("/api/solar", []() { server.send(200, "application/json", buildJsonPayload()); });
  server.begin();

  pollAndUpload();
  last_poll_ms = millis();
}

void loop() {
  ensureWifiConnected();
  server.handleClient();

  if (millis() - last_poll_ms >= POLL_INTERVAL_MS) {
    last_poll_ms = millis();
    pollAndUpload();
  }
  delay(10);
}
