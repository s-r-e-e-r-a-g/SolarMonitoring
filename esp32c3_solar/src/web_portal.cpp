#include "web_portal.h"

#include <DNSServer.h>
#include <Update.h>
#include <WebServer.h>
#include <WiFi.h>

#include "cloud_upload.h"

namespace {

WebServer server(80);
DNSServer dns_server;
AppSettings* g_cfg = nullptr;
RuntimeStatus* g_status = nullptr;
ActionCallback g_on_poll_now = nullptr;
ActionCallback g_on_ping_now = nullptr;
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
:root{--bg:#060911;--card:#0e1526;--b:rgba(148,163,184,.18);--t:#f1f5f9;--m:#94a3b8;--sun:#f59e0b;--ok:#10b981;--err:#fb7185;--pv:#38bdf8}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font-family:system-ui,-apple-system,sans-serif;padding:16px}
.wrap{max-width:680px;margin:0 auto}.card{background:var(--card);border:1px solid var(--b);border-radius:16px;padding:18px;margin-bottom:14px}
.head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
h1{font-size:1.25rem;margin:0 0 2px}h2{font-size:.92rem;margin:0 0 10px;color:var(--sun);text-transform:uppercase;letter-spacing:.06em}
p.sub{margin:0;color:var(--m);font-size:.82rem}
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:10px}
.kpi{background:#080d1a;border:1px solid var(--b);border-radius:12px;padding:10px 12px}
.kpi span{display:block;font-size:.7rem;color:var(--m)}.kpi b{display:block;font-size:1.15rem;margin-top:4px;font-family:ui-monospace,monospace}
.row{display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid rgba(148,163,184,.1);font-size:.86rem}
.row:last-child{border-bottom:0}.val{font-weight:700;font-family:ui-monospace,monospace}
label{display:block;font-size:.76rem;color:var(--m);margin:10px 0 4px}
input,select{width:100%;height:40px;padding:0 11px;border-radius:10px;border:1px solid var(--b);background:#070c17;color:var(--t);font-size:.9rem}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:12px}
.btn{display:inline-block;width:100%;padding:10px 12px;border-radius:10px;border:0;font-weight:700;font-size:.85rem;cursor:pointer;text-align:center;text-decoration:none}
.btn-sun{background:var(--sun);color:#090d16}.btn-sec{background:#1e293b;color:var(--t)}
.btn-pv{background:rgba(56,189,248,.16);color:#7dd3fc;border:1px solid rgba(56,189,248,.3)}
.btn-danger{background:rgba(251,113,133,.16);color:#fda4af;border:1px solid rgba(251,113,133,.35)}
.pill{display:inline-block;padding:3px 9px;border-radius:999px;font-size:.74rem;font-weight:700}
.pill.ok{background:rgba(16,185,129,.16);color:#6ee7b7}.pill.bad{background:rgba(251,113,133,.16);color:#fda4af}
.scan-row{display:flex;gap:8px;align-items:center}.scan-row select{flex:1}.scan-row button{width:auto;padding:0 14px;height:40px}
.spark{width:100%;height:78px;background:#070c17;border:1px solid var(--b);border-radius:12px;padding:6px;margin-top:6px}
@media(max-width:560px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.actions{grid-template-columns:1fr}}
)CSS";

const char kDashboardHtml[] PROGMEM = R"HTML(<!doctype html><html><head><meta charset='utf-8'>
<meta name='viewport' content='width=device-width,initial-scale=1'>
<title>ESP32-C3 Solar Node (solar-monitor.local)</title><style>%CSS%</style></head><body><div class='wrap'>
<div class='card'><div class='head'><div><h1>ESP32-C3 Solar Node</h1>
<p class='sub'>UTL GT-4-GXS1 · <span id='sn'>SN —</span></p></div>
<span id='wifiPill' class='pill bad'>Connecting…</span></div>
<div class='grid'>
<div class='kpi'><span>AC Output</span><b id='acW'>0 W</b></div>
<div class='kpi'><span>PV1 Input</span><b id='pvW'>0 W</b></div>
<div class='kpi'><span>Today / Total</span><b id='kwh'>0.0 / 0.0</b></div>
<div class='kpi'><span>PV1 (V / A)</span><b id='pvVA'>0.0V / 0.0A</b></div>
<div class='kpi'><span>Grid (V / Hz)</span><b id='grid'>0.0V / 0.00Hz</b></div>
<div class='kpi'><span>Core Temp</span><b id='temp'>— °C</b></div>
</div>
<svg id='spark' class='spark' viewBox='0 0 300 60' preserveAspectRatio='none'>
<polyline id='sparkLine' fill='none' stroke='#f59e0b' stroke-width='2.2' points='0,55 300,55'/></svg>
</div>

<div class='card'><h2>Node, Keep-Alive &amp; Diagnostics</h2>
<div class='row'><span>Inverter Status</span><span class='val' id='invStat'>—</span></div>
<div class='row'><span>Render Upload</span><span class='val' id='cloudStat'>—</span></div>
<div class='row'><span>Keep-Alive Ping (10m)</span><span class='val' id='kaStat'>—</span></div>
<div class='row'><span>Polls (OK / Fail)</span><span class='val' id='pollCnt'>0 / 0</span></div>
<div class='row'><span>Uploads / Flash Queue</span><span class='val' id='upCnt'>0 / 0 queued</span></div>
<div class='row'><span>NTP Clock / Wi-Fi / Heap</span><span class='val' id='sysInfo'>—</span></div>
<div class='row'><span>Uptime</span><span class='val' id='uptime'>0s</span></div>
<div class='actions'>
<button class='btn btn-pv' onclick='doAction("/api/poll")'>Poll &amp; Upload Now</button>
<button class='btn btn-sec' onclick='doAction("/api/ping")'>Ping Render Now</button>
<a class='btn btn-sec' id='cloudLink' href='#' target='_blank'>Open Render Cloud &#8599;</a>
<a class='btn btn-sun' href='/setup'>&#9881; Setup &amp; OTA Update</a>
</div>
<div class='actions' style='margin-top:8px'>
<a class='btn btn-sec' href='/api/solar' target='_blank'>Live JSON</a>
<button class='btn btn-danger' onclick='if(confirm("Reboot ESP32-C3?"))doAction("/api/reboot")'>Reboot Node</button>
</div></div></div>
<script>
const $=id=>document.getElementById(id);
function fmtDur(s){const h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sec=s%60;return (h?h+'h ':'')+(m?m+'m ':'')+sec+'s';}
async function refresh(){
 try{
  const r=await fetch('/api/solar');const d=await r.json();
  $('sn').textContent=d.serial?('SN '+d.serial+' · '+d.status):'Inverter sleeping / offline';
  $('wifiPill').className='pill '+(d.wifi_ok?'ok':'bad');
  $('wifiPill').textContent=d.wifi_ok?(d.ssid+' ('+d.ip+')'):'AP Setup Mode';
  $('acW').textContent=Math.round(d.ac_w)+' W';
  $('pvW').textContent=Math.round(d.pv1_w)+' W';
  $('kwh').textContent=d.daily_kwh.toFixed(1)+' / '+d.total_kwh.toFixed(0);
  $('pvVA').textContent=d.pv1_v.toFixed(1)+'V / '+d.pv1_a.toFixed(1)+'A';
  $('grid').textContent=d.grid_v.toFixed(1)+'V / '+d.grid_hz.toFixed(2)+'Hz';
  $('temp').textContent=d.valid?(d.temp_c.toFixed(1)+' °C'):'— °C';
  $('invStat').textContent=d.valid?(d.status+' (seen '+d.inv_age_s+'s ago)'):('Sleeping / Offline ('+(d.inv_age_s>=0?d.inv_age_s+'s ago':'never')+')');
  $('cloudStat').textContent=d.cloud_ok?('OK (HTTP '+d.http_code+')'):(d.http_code?'HTTP '+d.http_code:'Pending');
  $('kaStat').textContent=(d.ka_ok?'OK':'Idle')+' (HTTP '+d.ka_code+' · next '+d.ka_next_s+'s)';
  $('pollCnt').textContent=d.poll_ok+' / '+d.poll_fail;
  $('upCnt').textContent=d.up_ok+' OK / '+d.up_fail+' fail ('+d.retry_q+' on flash)';
  $('sysInfo').textContent=(d.ntp_ok?'NTP OK':'NTP pending')+' · '+d.rssi+' dBm · '+d.heap_kb+' KB';
  $('uptime').textContent=fmtDur(d.uptime_s);
  if(d.dashboard_url)$('cloudLink').href=d.dashboard_url;
 }catch(e){}
 try{
  const h=await fetch('/api/local-history');const pts=await h.json();
  if(pts.length>1){
   const mx=Math.max(100,...pts.map(p=>p.ac_w));
   const coords=pts.map((p,i)=>((i/(pts.length-1))*300).toFixed(1)+','+(56-(p.ac_w/mx)*50).toFixed(1)).join(' ');
   $('sparkLine').setAttribute('points',coords);
  }
 }catch(e){}
}
async function doAction(url){await fetch(url,{method:'POST'});setTimeout(refresh,600);}
refresh();setInterval(refresh,5000);
</script></body></html>)HTML";

void handleDashboard() {
  String page = FPSTR(kDashboardHtml);
  page.replace("%CSS%", FPSTR(kPageCss));
  server.send(200, "text/html", page);
}

void handleSetup() {
  String html;
  html.reserve(4200);
  html += F("<!doctype html><html><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>Solar Node Setup &amp; OTA</title><style>");
  html += FPSTR(kPageCss);
  html += F("</style></head><body><div class='wrap'><form class='card' method='POST' action='/api/save'>"
            "<h1>Wi-Fi &amp; Server Setup</h1>"
            "<p class='sub'>Saved in NVS flash · Reachable at <b>http://solar-monitor.local/setup</b></p>"
            "<h2>1. Home 2.4 GHz Wi-Fi</h2>"
            "<label>Scan Nearby Networks</label>"
            "<div class='scan-row'><select id='nets'><option value=''>Tap Scan...</option></select>"
            "<button type='button' class='btn btn-sec' onclick='scanNets()'>Scan</button></div>"
            "<label>Wi-Fi SSID</label><input id='ssid' name='ssid' required value='");
  html += htmlEscape(g_cfg->wifi_ssid);
  html += F("'><label>Wi-Fi Password</label><input name='pass' type='password' placeholder='");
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
  html += F("'></div></div><h2>3. Render Cloud &amp; Keep-Alive</h2>"
            "<label>Ingest Endpoint URL</label><input name='srv_url' required value='");
  html += htmlEscape(g_cfg->server_url);
  html += F("'><div class='grid2'><div><label>Ingest API Key</label><input name='api_key' type='password' placeholder='");
  html += (g_cfg->api_key.length() > 0) ? F("(saved - blank keeps)") : F("Optional API key");
  html += F("'></div><div><label>Keep-Alive Ping (sec)</label><input name='ka_s' type='number' min='60' max='1800' required value='");
  html += String(g_cfg->keepalive_s);
  html += F("'></div></div><button class='btn btn-sun' style='margin-top:14px' type='submit'>Save &amp; Reboot</button>"
            "<a class='btn btn-sec' style='margin-top:8px' href='/'>Back to Live Node</a></form>"
            "<form class='card' method='POST' action='/api/ota' enctype='multipart/form-data'>"
            "<h2>4. Wireless Firmware Update (OTA)</h2>"
            "<p class='sub'>Upload <code>firmware.bin</code> from <code>.pio/build/esp32-c3-devkitm-1/</code></p>"
            "<label>Firmware Binary (.bin)</label><input type='file' name='firmware' accept='.bin' required style='padding-top:7px'>"
            "<button class='btn btn-pv' style='margin-top:10px' type='submit'>Upload &amp; Flash OTA</button></form>"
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
    g_cfg->poll_interval_s = static_cast<uint32_t>(constrain(sec, 5L, 3600L));
  }
  if (server.hasArg("ka_s")) {
    long ka = server.arg("ka_s").toInt();
    g_cfg->keepalive_s = static_cast<uint32_t>(constrain(ka, 60L, 1800L));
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
  html += F("</b>...</p><p class='sub' style='margin-top:8px'>Open <a style='color:#38bdf8' href='http://solar-monitor.local/'>http://solar-monitor.local/</a> once connected.</p>"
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
  const unsigned long now = millis();
  const long inv_age_s =
      (g_status->last_inverter_ok_ms > 0) ? static_cast<long>((now - g_status->last_inverter_ok_ms) / 1000UL) : -1;
  const unsigned long elapsed_touch_ms = now - g_status->last_render_touch_ms;
  const unsigned long ka_interval_ms = g_cfg->keepalive_s * 1000UL;
  const unsigned long ka_next_s =
      (elapsed_touch_ms >= ka_interval_ms) ? 0UL : (ka_interval_ms - elapsed_touch_ms) / 1000UL;

  char buf[900];
  snprintf(buf, sizeof(buf),
           "{\"valid\":%s,\"fw_version\":\"%s\",\"serial\":\"%s\",\"status\":\"%s\","
           "\"fault_w1\":%lu,\"fault_w2\":%lu,"
           "\"pv1_v\":%.1f,\"pv1_a\":%.1f,\"pv1_w\":%.1f,"
           "\"pv2_v\":%.1f,\"pv2_a\":%.1f,\"pv2_w\":%.1f,"
           "\"grid_v\":%.1f,\"grid_a\":%.1f,\"grid_hz\":%.2f,"
           "\"ac_w\":%.1f,\"daily_kwh\":%.1f,\"total_kwh\":%.1f,\"temp_c\":%.1f,"
           "\"wifi_ok\":%s,\"ntp_ok\":%s,\"ssid\":\"%s\",\"ip\":\"%s\",\"rssi\":%d,"
           "\"cloud_ok\":%s,\"http_code\":%d,\"ka_ok\":%s,\"ka_code\":%d,\"ka_next_s\":%lu,"
           "\"inv_age_s\":%ld,\"poll_ok\":%lu,\"poll_fail\":%lu,"
           "\"up_ok\":%lu,\"up_fail\":%lu,\"retry_q\":%u,"
           "\"heap_kb\":%lu,\"uptime_s\":%lu,\"dashboard_url\":\"%s\"}",
           d.valid ? "true" : "false", kSolarFwVersion, d.serial, solarStatusText(d.status_code),
           static_cast<unsigned long>(d.fault_w1),
           static_cast<unsigned long>(d.fault_w2),
           d.pv1_v, d.pv1_a, d.pv1_w,
           d.pv2_v, d.pv2_a, d.pv2_w,
           d.grid_v, d.grid_a, d.grid_hz,
           d.ac_w, d.daily_kwh, d.total_kwh, d.temp_c,
           WiFi.status() == WL_CONNECTED ? "true" : "false",
           g_status->ntp_synced ? "true" : "false",
           WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), WiFi.RSSI(),
           g_status->cloud_ok ? "true" : "false", g_status->last_http_code,
           g_status->keepalive_ok ? "true" : "false", g_status->last_keepalive_code, ka_next_s,
           inv_age_s,
           static_cast<unsigned long>(g_status->poll_ok_count),
           static_cast<unsigned long>(g_status->poll_fail_count),
           static_cast<unsigned long>(g_status->upload_ok_count),
           static_cast<unsigned long>(g_status->upload_fail_count),
           static_cast<unsigned int>(g_status->retry_count),
           static_cast<unsigned long>(ESP.getFreeHeap() / 1024UL),
           static_cast<unsigned long>(now / 1000UL),
           deriveDashboardUrl(g_cfg->server_url).c_str());
  server.send(200, "application/json", buf);
}

void handleLocalHistory() {
  String json = "[";
  const size_t n = g_status->history_count;
  const size_t start = (n < kLocalHistoryCap) ? 0 : g_status->history_head;
  for (size_t i = 0; i < n; ++i) {
    const size_t idx = (start + i) % kLocalHistoryCap;
    const LocalHistorySample& s = g_status->history[idx];
    if (i > 0) json += ",";
    char item[140];
    snprintf(item, sizeof(item),
             "{\"t\":%lu,\"ac_w\":%.1f,\"pv1_w\":%.1f,\"grid_v\":%.1f,\"daily_kwh\":%.1f,\"temp_c\":%.1f}",
             static_cast<unsigned long>(s.uptime_s), s.ac_w, s.pv1_w, s.grid_v, s.daily_kwh, s.temp_c);
    json += item;
  }
  json += "]";
  server.send(200, "application/json", json);
}

void handleOtaUpload() {
  HTTPUpload& upload = server.upload();
  if (upload.status == UPLOAD_FILE_START) {
    Serial.printf("OTA Update Start: %s\n", upload.filename.c_str());
    if (!Update.begin(UPDATE_SIZE_UNKNOWN)) {
      Update.printError(Serial);
    }
  } else if (upload.status == UPLOAD_FILE_WRITE) {
    if (Update.write(upload.buf, upload.currentSize) != upload.currentSize) {
      Update.printError(Serial);
    }
  } else if (upload.status == UPLOAD_FILE_END) {
    if (Update.end(true)) {
      Serial.printf("OTA Update Success: %u bytes\n", upload.totalSize);
    } else {
      Update.printError(Serial);
    }
  }
}

}  // namespace

void initWebPortal(AppSettings& cfg, RuntimeStatus& status, bool ap_mode,
                   ActionCallback on_poll_now, ActionCallback on_ping_now) {
  g_cfg = &cfg;
  g_status = &status;
  g_on_poll_now = on_poll_now;
  g_on_ping_now = on_ping_now;

  if (ap_mode) {
    dns_server.start(53, "*", WiFi.softAPIP());
  }

  server.on("/", HTTP_GET, handleDashboard);
  server.on("/setup", HTTP_GET, handleSetup);
  server.on("/api/scan", HTTP_GET, handleScan);
  server.on("/api/save", HTTP_POST, handleSave);
  server.on("/api/reset", HTTP_POST, handleReset);
  server.on("/api/solar", HTTP_GET, handleApiSolar);
  server.on("/api/local-history", HTTP_GET, handleLocalHistory);
  server.on("/api/poll", HTTP_POST, []() {
    if (g_on_poll_now) g_on_poll_now();
    server.send(200, "application/json", "{\"ok\":true}");
  });
  server.on("/api/ping", HTTP_POST, []() {
    if (g_on_ping_now) g_on_ping_now();
    server.send(200, "application/json", "{\"ok\":true}");
  });
  server.on("/api/reboot", HTTP_POST, []() {
    server.send(200, "application/json", "{\"ok\":true}");
    g_reboot_pending = true;
    g_reboot_at_ms = millis() + 600UL;
  });
  server.on(
      "/api/ota", HTTP_POST,
      []() {
        const bool ok = !Update.hasError();
        server.send(200, "text/html",
                    ok ? "<html><body style='background:#060911;color:#6ee7b7;font-family:sans-serif;padding:24px'><h2>OTA Flash OK! Rebooting...</h2></body></html>"
                       : "<html><body style='background:#060911;color:#fb7185;font-family:sans-serif;padding:24px'><h2>OTA Update Failed!</h2></body></html>");
        if (ok) {
          g_reboot_pending = true;
          g_reboot_at_ms = millis() + 800UL;
        }
      },
      handleOtaUpload);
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
