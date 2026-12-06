#include "cloud_upload.h"

#include <HTTPClient.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>

#include "config.h"

namespace {

bool postJson(const char* url, const String& json_body) {
  HTTPClient http;
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  http.setTimeout(8000);

  const bool is_https = strncmp(url, "https://", 8) == 0;
  WiFiClient plain_client;
  WiFiClientSecure secure_client;

  bool started = false;
  if (is_https) {
    secure_client.setInsecure();
    started = http.begin(secure_client, url);
  } else {
    started = http.begin(plain_client, url);
  }
  if (!started) {
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  if (strlen(INGEST_API_KEY) > 0) {
    http.addHeader("X-API-Key", INGEST_API_KEY);
  }

  const int code = http.POST(json_body);
  http.end();
  if (code < 200 || code >= 300) {
    Serial.printf("Server ingest failed: HTTP %d\n", code);
    return false;
  }
  return true;
}

}  // namespace

bool uploadSolarData(const SolarData& d) {
  char body[384];
  snprintf(body, sizeof(body),
           "{\"serial\":\"%s\",\"status_code\":%u,\"status\":\"%s\","
           "\"pv1_v\":%.1f,\"pv1_a\":%.1f,\"pv1_w\":%.1f,"
           "\"grid_v\":%.1f,\"grid_a\":%.1f,\"grid_hz\":%.2f,"
           "\"ac_w\":%.1f,\"daily_kwh\":%.1f,\"total_kwh\":%.1f,\"temp_c\":%.1f}",
           d.serial, d.status_code, solarStatusText(d.status_code),
           d.pv1_v, d.pv1_a, d.pv1_w,
           d.grid_v, d.grid_a, d.grid_hz,
           d.ac_w, d.daily_kwh, d.total_kwh, d.temp_c);
  return postJson(SERVER_INGEST_URL, String(body));
}
