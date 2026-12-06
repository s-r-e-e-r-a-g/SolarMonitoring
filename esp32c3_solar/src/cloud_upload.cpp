#include "cloud_upload.h"

#include <HTTPClient.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>

namespace {

bool postJson(const String& url, const String& api_key, const String& json_body,
              int& out_http_code) {
  out_http_code = -1;
  if (url.length() < 8) {
    return false;
  }

  HTTPClient http;
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  http.setTimeout(8000);

  const bool is_https = url.startsWith("https://");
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
  if (api_key.length() > 0) {
    http.addHeader("X-API-Key", api_key);
  }

  out_http_code = http.POST(json_body);
  http.end();
  if (out_http_code < 200 || out_http_code >= 300) {
    Serial.printf("Server ingest failed: HTTP %d\n", out_http_code);
    return false;
  }
  return true;
}

}  // namespace

bool uploadSolarData(const SolarData& d, const String& url, const String& api_key,
                     int& out_http_code) {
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
  return postJson(url, api_key, String(body), out_http_code);
}
