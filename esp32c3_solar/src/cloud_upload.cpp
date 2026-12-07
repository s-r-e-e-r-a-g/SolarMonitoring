#include "cloud_upload.h"

#include <HTTPClient.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>

namespace {

bool sendHttp(const String& url, const char* method, const String& api_key,
              const String& json_body, int& out_http_code, uint16_t timeout_ms) {
  out_http_code = -1;
  if (url.length() < 8) {
    return false;
  }

  HTTPClient http;
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  http.setTimeout(timeout_ms);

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

  if (strcmp(method, "POST") == 0) {
    http.addHeader("Content-Type", "application/json");
    if (api_key.length() > 0) {
      http.addHeader("X-API-Key", api_key);
    }
    out_http_code = http.POST(json_body);
  } else {
    out_http_code = http.GET();
  }

  http.end();
  return out_http_code >= 200 && out_http_code < 300;
}

}  // namespace

String deriveDashboardUrl(const String& ingest_url) {
  const int idx = ingest_url.indexOf("/api/");
  if (idx > 8) {
    return ingest_url.substring(0, idx);
  }
  return ingest_url;
}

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
  const bool ok = sendHttp(url, "POST", api_key, String(body), out_http_code, 8000);
  if (!ok) {
    Serial.printf("Server ingest failed: HTTP %d\n", out_http_code);
  }
  return ok;
}

bool pingRenderHealth(const String& ingest_url, int& out_http_code) {
  const String health_url = deriveDashboardUrl(ingest_url) + "/api/health";
  // Allow 15s timeout in case Render was waking up from cold sleep
  const bool ok = sendHttp(health_url, "GET", "", "", out_http_code, 15000);
  Serial.printf("Render keep-alive ping (%s): HTTP %d\n", health_url.c_str(), out_http_code);
  return ok;
}
