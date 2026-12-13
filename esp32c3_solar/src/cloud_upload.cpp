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

String serializeReadingJson(const SolarData& d) {
  char body[560];
  if (d.ts > 1700000000UL) {
    snprintf(body, sizeof(body),
             "{\"ts\":%lu,\"serial\":\"%s\",\"status_code\":%u,\"status\":\"%s\","
             "\"fault_w1\":%lu,\"fault_w2\":%lu,"
             "\"pv1_v\":%.1f,\"pv1_a\":%.1f,\"pv1_w\":%.1f,"
             "\"pv2_v\":%.1f,\"pv2_a\":%.1f,\"pv2_w\":%.1f,"
             "\"grid_v\":%.1f,\"grid_a\":%.1f,\"grid_hz\":%.2f,"
             "\"ac_w\":%.1f,\"daily_kwh\":%.1f,\"total_kwh\":%.1f,\"temp_c\":%.1f}",
             static_cast<unsigned long>(d.ts),
             d.serial, d.status_code, solarStatusText(d.status_code),
             static_cast<unsigned long>(d.fault_w1),
             static_cast<unsigned long>(d.fault_w2),
             d.pv1_v, d.pv1_a, d.pv1_w,
             d.pv2_v, d.pv2_a, d.pv2_w,
             d.grid_v, d.grid_a, d.grid_hz,
             d.ac_w, d.daily_kwh, d.total_kwh, d.temp_c);
  } else {
    snprintf(body, sizeof(body),
             "{\"serial\":\"%s\",\"status_code\":%u,\"status\":\"%s\","
             "\"fault_w1\":%lu,\"fault_w2\":%lu,"
             "\"pv1_v\":%.1f,\"pv1_a\":%.1f,\"pv1_w\":%.1f,"
             "\"pv2_v\":%.1f,\"pv2_a\":%.1f,\"pv2_w\":%.1f,"
             "\"grid_v\":%.1f,\"grid_a\":%.1f,\"grid_hz\":%.2f,"
             "\"ac_w\":%.1f,\"daily_kwh\":%.1f,\"total_kwh\":%.1f,\"temp_c\":%.1f}",
             d.serial, d.status_code, solarStatusText(d.status_code),
             static_cast<unsigned long>(d.fault_w1),
             static_cast<unsigned long>(d.fault_w2),
             d.pv1_v, d.pv1_a, d.pv1_w,
             d.pv2_v, d.pv2_a, d.pv2_w,
             d.grid_v, d.grid_a, d.grid_hz,
             d.ac_w, d.daily_kwh, d.total_kwh, d.temp_c);
  }
  return String(body);
}

bool uploadSolarData(const SolarData& d, const String& url, const String& api_key,
                     int& out_http_code) {
  const bool ok = sendHttp(url, "POST", api_key, serializeReadingJson(d), out_http_code, 8000);
  if (!ok) {
    Serial.printf("Server ingest failed: HTTP %d\n", out_http_code);
  }
  return ok;
}

bool uploadSolarBatch(const SolarData* items, size_t count, const String& ingest_url,
                      const String& api_key, int& out_http_code) {
  if (items == nullptr || count == 0) {
    out_http_code = 200;
    return true;
  }
  String batch_url = deriveDashboardUrl(ingest_url) + "/api/ingest/batch";
  String body;
  body.reserve(count * 360 + 24);
  body = "{\"items\":[";
  for (size_t i = 0; i < count; ++i) {
    if (i > 0) body += ",";
    body += serializeReadingJson(items[i]);
  }
  body += "]}";
  const bool ok = sendHttp(batch_url, "POST", api_key, body, out_http_code, 12000);
  if (!ok) {
    Serial.printf("Batch ingest failed (%u items): HTTP %d\n",
                  static_cast<unsigned int>(count), out_http_code);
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
