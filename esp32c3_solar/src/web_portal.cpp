#include "web_portal.h"

#include <DNSServer.h>
#include <WebServer.h>
#include <WiFi.h>

namespace {

WebServer server(80);
DNSServer dns_server;
AppSettings* g_cfg = nullptr;
RuntimeStatus* g_status = nullptr;
bool g_reboot_pending = false;
unsigned long g_reboot_at_ms = 0;

String htmlEscape(const String& s) {
  String out;
  out.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); ++i) {
    char c = s[i];
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else out += c;
  }
  return out;
}

const char kPageCss[] PROGMEM = R"CSS(
:root{--bg:#060911;--card:#0e1526;--b:rgba(148,163,184,.18);--t:#f1f5f9;--m:#94a3b8;--sun:#f59e0b;--ok:#10b981;--err:#fb7185}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font-family:system-ui,-apple-system,sans-serif;padding:18px}
.wrap{max-width:560px;margin:0 auto}.card{background:var(--card);border:1px solid var(--b);border-radius:16px;padding:18px;margin-bottom:14px}
h1{font-size:1.25rem;margin:0 0 4px}h2{font-size:.95rem;margin:0 0 12px;color:var(--sun)}p.sub{margin:0 0 14px;color:var(--m);font-size:.84rem}
.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid rgba(148,163,184,.1);font-size:.9rem}
.row:last-child{border-bottom:0}.val{font-weight:700;font-family:ui-monospace,monospace}
label{display:block;font-size:.78rem;color:var(--m);margin:10px 0 4px}
input,select{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--b);background:#070c17;color:var(--t);font-size:.92rem}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btn{display:inline-block;width:100%;padding:11px 14px;border-radius:11px;border:0;font-weight:700;font-size:.92rem;cursor:pointer;text-align:center;text-decoration:none}
.btn-sun{background:var(--sun);color:#090d16;margin-top:14px}.btn-sec{background:#1e293b;color:var(--t);margin-top:8px}
.btn-danger{background:rgba(251,113,133,.16);color:#fda4af;border:1px solid rgba(251,113,133,.35);margin-top:8px}
.pill{display:inline-block;padding:3px 9px;border-radius:999px;font-size:.75rem;font-weight:700}
.pill.ok{background:rgba(16,185,129,.16);color:#6ee7b7}.pill.bad{background:rgba(251,113,133,.16);color:#fda4af}
.scan-row{display:flex;gap:8px;align-items:center}.scan-row select{flex:1}.scan-row button{width:auto;margin-top:0;padding:10px 14px}
)CSS";

void handleDashboard() {
  const SolarData& d = g_status->solar;
  const bool wifi_ok = WiFi.status() == WL_CONNECTED;

  String html;
  html.reserve(2400);
  html += F("<!doctype html><html><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<meta http-equiv='refresh' content='10'>"
            "<title>ESP32-C3 Solar Node</title><style>");
  html += FPSTR(kPageCss);
  html += F("</style></head><body><div class='wrap'><div class='card'><h1>ESP32-C3 Solar Node</h1>"
            "<p class='sub'>UTL GT-4-GXS1 Local Bridge &amp; Cloud Uploader</p>");

  html += F("<div class='row'><span>Wi-Fi</span><span class='val'>");
  if (wifi_ok) {
    html += F("<span class='pill ok'>");
    html += htmlEscape(WiFi.SSID());
    html += F(" (solar.local / ");
    html += WiFi.localIP().toString();
    html += F(")</span>");
  } else {
    html += F("<span class='pill bad'>AP Mode (192.168.4.1)</span>");
  }
  html += F("</span></div>");

  html += F("<div class='row'><span>Render Cloud Sync</span><span class='val'>");
  if (g_status->cloud_ok) {
    html += F("<span class='pill ok'>OK (HTTP ");
    html += String(g_status->last_http_code);
    html += F(")</span>");
  } else {
    html += F("<span class='pill bad'>");
    html += (g_status->last_http_code != 0) ? ("HTTP " + String(g_status->last_http_code)) : String("Pending");
    html += F("</span>");
  }
  html += F("</span></div></div>");

  html += F("<div class='card'><h2>Live Inverter Telemetry</h2>");
  if (d.valid) {
    char buf[64];
    html += "<div class='row'><span>Serial / Status</span><span class='val'>" +
            htmlEscape(String(d.serial)) + " · " + solarStatusText(d.status_code) + "</span></div>";
    snprintf(buf, sizeof(buf), "%.1f W", d.ac_w);
    html += String("<div class='row'><span>AC Output</span><span class='val'>") + buf + "</span></div>";
    snprintf(buf, sizeof(buf), "%.1f V · %.1f A (%.0f W)", d.pv1_v, d.pv1_a, d.pv1_w);
    html += String("<div class='row'><span>PV1 Input</span><span class='val'>") + buf + "</span></div>";
    snprintf(buf, sizeof(buf), "%.1f V · %.1f A · %.2f Hz", d.grid_v, d.grid_a, d.grid_hz);
    html += String("<div class='row'><span>Utility Grid</span><span class='val'>") + buf + "</span></div>";
    snprintf(buf, sizeof(buf), "%.1f kWh / %.1f kWh", d.daily_kwh, d.total_kwh);
    html += String("<div class='row'><span>Today / Total</span><span class='val'>") + buf + "</span></div>";
    snprintf(buf, sizeof(buf), "%.1f &deg;C", d.temp_c);
    html += String("<div class='row'><span>Temperature</span><span class='val'>") + buf + "</span></div>";
  } else {
    html += F("<p class='sub'>Inverter unreachable or sleeping (night mode). Retrying automatically.</p>");
  }
  html += F("<a class='btn btn-sun' href='/setup'>&#9881; Configure Wi-Fi &amp; Server</a>"
            "</div></div></body></html>");
  server.send(200, "text/html", html);
}

void handleSetup() {
  String html;
  html.reserve(3400);
  html += F("<!doctype html><html><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>Solar Node Setup</title><style>");
  html += FPSTR(kPageCss);
  html += F("</style></head><body><div class='wrap'><form class='card' method='POST' action='/api/save'>"
            "<h1>Wi-Fi &amp; Server Setup</h1>"
            "<p class='sub'>Settings are saved in flash memory across reboots.</p>"
            "<h2>1. Home 2.4 GHz Wi-Fi</h2>"
            "<label>Scan Nearby Networks</label>"
            "<div class='scan-row'><select id='nets'><option value=''>Tap Scan...</option></select>"
            "<button type='button' class='btn btn-sec' onclick='scanNets()'>Scan</button></div>"
            "<label>Wi-Fi SSID</label>"
            "<input id='ssid' name='ssid' required value='");
  html += htmlEscape(g_cfg->wifi_ssid);
  html += F("'><label>Wi-Fi Password</label>"
            "<input name='pass' type='password' placeholder='");
  html += (g_cfg->wifi_pass.length() > 0) ? F("(saved - leave blank to keep)") : F("Enter 2.4 GHz Wi-Fi password");
  html += F("'><h2>2. Inverter Bridge</h2><div class='grid2'>"
            "<div><label>Inverter Wi-Fi IP</label><input name='inv_host' required value='");
  html += htmlEscape(g_cfg->inverter_host);
  html += F("'></div><div><label>TCP Port</label><input name='inv_port' type='number' required value='");
  html += String(g_cfg->inverter_port);
  html += F("'></div></div><div class='grid2'><div><label>Modbus Slave ID</label>"
            "<input name='inv_slave' type='number' required value='");
  html += String(g_cfg->inverter_slave);
  html += F("'></div><div><label>Poll Interval (sec)</label><input name='poll_s' type='number' min='5' max='3600' required value='");
  html += String(g_cfg->poll_interval_s);
  html += F("'></div></div><h2>3. Render Cloud Server</h2>"
            "<label>Ingest Endpoint URL</label><input name='srv_url' required value='");
  html += htmlEscape(g_cfg->server_url);
  html += F("'><label>Ingest API Key (X-API-Key)</label><input name='api_key' type='password' placeholder='");
  html += (g_cfg->api_key.length() > 0) ? F("(saved - leave blank to keep)") : F("Optional API key");
  html += F("'><button class='btn btn-sun' type='submit'>Save &amp; Reboot</button>"
            "<a class='btn btn-sec' href='/'>Back to Live Status</a></form>"
            "<form class='card' method='POST' action='/api/reset' onsubmit=\"return confirm('Reset all settings to defaults?');\">"
            "<button class='btn btn-danger' type='submit'>Factory Reset Settings</button></form>"
            "</div><script>"
            "async function scanNets(){"
            "const sel=document.getElementById('nets');sel.innerHTML='<option>Scanning...</option>';"
            "try{const r=await fetch('/api/scan');const list=await r.json();"
            "sel.innerHTML='<option value=\"\">Select a network...</option>';"
            "list.forEach(n=>{const o=document.createElement('option');o.value=n.ssid;"
            "o.textContent=n.ssid+' ('+n.rssi+' dBm)';sel.appendChild(o);});"
            "sel.onchange=()=>{if(sel.value)document.getElementById('ssid').value=sel.value;};"
            "}catch(e){sel.innerHTML='<option>Scan failed</option>';}}"
            "</script></body></html>");
  server.send(200, "text/html", html);
}

void handleScan() {
  const int n = WiFi.scanNetworks();
  String json = "[";
  for (int i = 0; i < n; ++i) {
    if (i > 0) json += ",";
    String ssid = WiFi.SSID(i);
    ssid.replace("\"", "\\\"");
    json += "{\"ssid\":\"" + ssid + "\",\"rssi\":" + String(WiFi.RSSI(i)) + "}";
  }
  json += "]";
  WiFi.scanDelete();
  server.send(200, "application/json", json);
}

void handleSave() {
  if (server.hasArg("ssid")) g_cfg->wifi_ssid = server.arg("ssid");
  if (server.hasArg("pass") && server.arg("pass").length() > 0) {
    g_cfg->wifi_pass = server.arg("pass");
  }
  if (server.hasArg("inv_host")) g_cfg->inverter_host = server.arg("inv_host");
  if (server.hasArg("inv_port")) {
    int p = server.arg("inv_port").toInt();
    if (p > 0 && p <= 65535) g_cfg->inverter_port = static_cast<uint16_t>(p);
  }
  if (server.hasArg("inv_slave")) {
    int s = server.arg("inv_slave").toInt();
    if (s > 0 && s <= 247) g_cfg->inverter_slave = static_cast<uint8_t>(s);
  }
  if (server.hasArg("poll_s")) {
    long sec = server.arg("poll_s").toInt();
    if (sec < 5) sec = 5;
    if (sec > 3600) sec = 3600;
    g_cfg->poll_interval_s = static_cast<uint32_t>(sec);
  }
  if (server.hasArg("srv_url")) g_cfg->server_url = server.arg("srv_url");
  if (server.hasArg("api_key") && server.arg("api_key").length() > 0) {
    g_cfg->api_key = server.arg("api_key");
  }

  saveSettings(*g_cfg);

  String html = F("<!doctype html><html><head><meta charset='utf-8'>"
                  "<meta name='viewport' content='width=device-width,initial-scale=1'><style>");
  html += FPSTR(kPageCss);
  html += F("</style></head><body><div class='wrap'><div class='card'>"
            "<h1>Settings Saved</h1>"
            "<p class='sub'>Rebooting ESP32-C3 and connecting to <b>");
  html += htmlEscape(g_cfg->wifi_ssid);
  html += F("</b>...</p><p class='sub'>Once connected, open <a style='color:#38bdf8' href='http://solar.local/'>http://solar.local/</a> or <a style='color:#38bdf8' href='http://solar.local/setup'>http://solar.local/setup</a>.</p>"
            "</div></div></body></html>");
  server.send(200, "text/html", html);
  g_reboot_pending = true;
  g_reboot_at_ms = millis() + 900UL;
}

void handleReset() {
  clearSettings();
  server.send(200, "text/html",
              "<html><body style='background:#060911;color:#f1f5f9;font-family:sans-serif;padding:24px'>"
              "<h2>Settings cleared. Rebooting into SolarMonitor-Setup AP...</h2></body></html>");
  g_reboot_pending = true;
  g_reboot_at_ms = millis() + 900UL;
}

void handleApiSolar() {
  const SolarData& d = g_status->solar;
  char buf[440];
  snprintf(buf, sizeof(buf),
           "{\"valid\":%s,\"serial\":\"%s\",\"status\":\"%s\","
           "\"pv1_v\":%.1f,\"pv1_a\":%.1f,\"pv1_w\":%.1f,"
           "\"grid_v\":%.1f,\"grid_a\":%.1f,\"grid_hz\":%.2f,"
           "\"ac_w\":%.1f,\"daily_kwh\":%.1f,\"total_kwh\":%.1f,"
           "\"temp_c\":%.1f,\"wifi_ok\":%s,\"cloud_ok\":%s,\"http_code\":%d}",
           d.valid ? "true" : "false", d.serial, solarStatusText(d.status_code),
           d.pv1_v, d.pv1_a, d.pv1_w,
           d.grid_v, d.grid_a, d.grid_hz,
           d.ac_w, d.daily_kwh, d.total_kwh, d.temp_c,
           WiFi.status() == WL_CONNECTED ? "true" : "false",
           g_status->cloud_ok ? "true" : "false",
           g_status->last_http_code);
  server.send(200, "application/json", buf);
}

}  // namespace

void initWebPortal(AppSettings& cfg, RuntimeStatus& status, bool ap_mode) {
  g_cfg = &cfg;
  g_status = &status;

  if (ap_mode) {
    dns_server.start(53, "*", WiFi.softAPIP());
  }

  server.on("/", HTTP_GET, handleDashboard);
  server.on("/setup", HTTP_GET, handleSetup);
  server.on("/api/scan", HTTP_GET, handleScan);
  server.on("/api/save", HTTP_POST, handleSave);
  server.on("/api/reset", HTTP_POST, handleReset);
  server.on("/api/solar", HTTP_GET, handleApiSolar);
  server.onNotFound([ap_mode]() {
    if (ap_mode) {
      server.sendHeader("Location", "http://192.168.4.1/setup", true);
      server.send(302, "text/plain", "");
    } else {
      server.send(404, "text/plain", "Not found");
    }
  });
  server.begin();
}

void handleWebPortal(bool ap_mode) {
  if (ap_mode) {
    dns_server.processNextRequest();
  }
  server.handleClient();
  if (g_reboot_pending && millis() >= g_reboot_at_ms) {
    ESP.restart();
  }
}
