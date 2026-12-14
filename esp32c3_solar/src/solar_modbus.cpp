#include "solar_modbus.h"

#include <WiFi.h>
#include <WiFiClient.h>

namespace {

uint16_t modbusCrc16(const uint8_t* data, size_t len) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; ++bit) {
      crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
    }
  }
  return crc;
}

bool readHoldingRegisters(WiFiClient& client, uint8_t slave, uint16_t start,
                          uint16_t count, uint16_t* out_regs) {
  while (client.available() > 0) {
    client.read();
  }

  uint8_t req[8] = {
      slave,
      0x03,
      static_cast<uint8_t>(start >> 8),
      static_cast<uint8_t>(start & 0xFF),
      static_cast<uint8_t>(count >> 8),
      static_cast<uint8_t>(count & 0xFF),
      0,
      0,
  };
  const uint16_t req_crc = modbusCrc16(req, 6);
  req[6] = static_cast<uint8_t>(req_crc & 0xFF);
  req[7] = static_cast<uint8_t>(req_crc >> 8);

  if (client.write(req, sizeof(req)) != sizeof(req)) {
    return false;
  }

  const size_t expected_payload = count * 2;
  const size_t expected_frame = 3 + expected_payload + 2;
  uint8_t buf[128];
  if (expected_frame > sizeof(buf)) {
    return false;
  }

  size_t len = 0;
  const unsigned long deadline = millis() + 1500UL;
  while (millis() < deadline && len < expected_frame) {
    while (client.available() > 0 && len < sizeof(buf)) {
      const int b = client.read();
      if (b < 0) break;
      buf[len++] = static_cast<uint8_t>(b);
    }
    if (len < expected_frame) {
      delay(5);
    }
  }

  if (len < expected_frame) {
    return false;
  }
  if (buf[0] != slave || buf[1] != 0x03 || buf[2] != expected_payload) {
    return false;
  }

  const uint16_t rx_crc =
      static_cast<uint16_t>(buf[3 + expected_payload]) |
      (static_cast<uint16_t>(buf[4 + expected_payload]) << 8);
  if (rx_crc != modbusCrc16(buf, 3 + expected_payload)) {
    return false;
  }

  for (uint16_t i = 0; i < count; ++i) {
    out_regs[i] = (static_cast<uint16_t>(buf[3 + i * 2]) << 8) |
                  static_cast<uint16_t>(buf[4 + i * 2]);
  }
  return true;
}

void decodeAsciiSerial(const uint16_t* regs, size_t reg_count, char* dest, size_t dest_size) {
  size_t pos = 0;
  for (size_t i = 0; i < reg_count && pos + 2 < dest_size; ++i) {
    const char hi = static_cast<char>(regs[i] >> 8);
    const char lo = static_cast<char>(regs[i] & 0xFF);
    if (hi >= 32 && hi <= 126) dest[pos++] = hi;
    if (lo >= 32 && lo <= 126) dest[pos++] = lo;
  }
  dest[pos] = '\0';
}

}  // namespace

const char* solarStatusText(uint16_t code) {
  switch (code) {
    case 0: return "Standby";
    case 1: return "Self-check";
    case 2: return "Normal";
    case 3: return "Warning";
    case 4: return "Fault";
    default: return "Unknown";
  }
}

bool fetchSolarData(const char* host, uint16_t port, uint8_t slave, SolarData& out) {
  out = SolarData{};

  WiFiClient client;
  client.setTimeout(3);
  if (!client.connect(host, port)) {
    return false;
  }
  delay(100);

  uint16_t id_regs[8] = {0};
  uint16_t status_regs[32] = {0};
  uint16_t pv_regs[2] = {0};

  const bool ok =
      readHoldingRegisters(client, slave, 0, 8, id_regs) &&
      readHoldingRegisters(client, slave, 59, 32, status_regs) &&
      readHoldingRegisters(client, slave, 109, 2, pv_regs);

  uint16_t fault_regs[4] = {0};
  uint16_t pv2_regs[2] = {0};
  bool got_fault_regs = false;
  bool got_pv2_regs = false;
  if (ok) {
    // Optional extended Deye/UTL diagnostic registers (safe fallback to 0 if unsupported).
    got_fault_regs = readHoldingRegisters(client, slave, 103, 4, fault_regs);
    got_pv2_regs = readHoldingRegisters(client, slave, 111, 2, pv2_regs);
  }

  client.stop();
  if (!ok) {
    return false;
  }

  decodeAsciiSerial(&id_regs[3], 5, out.serial, sizeof(out.serial));
  out.status_code = status_regs[0];
  out.daily_kwh = status_regs[1] * 0.1f;

  const uint32_t total_raw =
      (static_cast<uint32_t>(status_regs[5]) << 16) | status_regs[4];
  out.total_kwh = total_raw * 0.1f;

  out.grid_v = status_regs[11] * 0.1f;
  out.grid_a = status_regs[17] * 0.1f;
  out.grid_hz = status_regs[20] * 0.01f;
  // Zero frozen Modbus reg 84 AC power when the inverter is in Fault or disconnected from the grid.
  out.ac_w = (out.status_code >= 4 || out.grid_v <= 1.0f) ? 0.0f : (status_regs[25] * 0.1f);
  out.temp_c = (static_cast<int32_t>(status_regs[31]) - 1000) * 0.1f;

  out.pv1_v = pv_regs[0] * 0.1f;
  out.pv1_a = pv_regs[1] * 0.1f;
  out.pv1_w = out.pv1_v * out.pv1_a;

  if (got_fault_regs) {
    out.fault_w1 = (static_cast<uint32_t>(fault_regs[1]) << 16) | fault_regs[0];
    out.fault_w2 = (static_cast<uint32_t>(fault_regs[3]) << 16) | fault_regs[2];
  }
  if (got_pv2_regs) {
    const float v2 = pv2_regs[0] * 0.1f;
    const float a2 = pv2_regs[1] * 0.1f;
    if (v2 >= 0.0f && v2 <= 1000.0f && a2 >= 0.0f && a2 <= 50.0f) {
      out.pv2_v = v2;
      out.pv2_a = a2;
      out.pv2_w = v2 * a2;
    }
  }
  out.valid = true;
  return true;
}

bool discoverInverterHost(uint16_t port, uint8_t slave, const String& skip_host,
                          String& found_host, SolarData& out,
                          void (*tick_cb)()) {
  if (WiFi.status() != WL_CONNECTED) {
    return false;
  }

  // Fast path: check the bridge's router-assigned DHCP hostname before scanning /24.
  IPAddress dns_ip;
  if (WiFi.hostByName("MSWBL2213.domain.name", dns_ip)) {
    const String dns_str = dns_ip.toString();
    if (dns_str != skip_host && fetchSolarData(dns_str.c_str(), port, slave, out)) {
      found_host = dns_str;
      return true;
    }
  }

  const IPAddress local_ip = WiFi.localIP();
  const IPAddress gw_ip = WiFi.gatewayIP();
  if (local_ip[0] == 0) {
    return false;
  }

  for (int last_octet = 1; last_octet <= 254; ++last_octet) {
    if (tick_cb && (last_octet % 4 == 0)) {
      tick_cb();
    }
    if (WiFi.status() != WL_CONNECTED) {
      return false;
    }
    if (last_octet == local_ip[3] || last_octet == gw_ip[3]) {
      continue;
    }

    IPAddress candidate(local_ip[0], local_ip[1], local_ip[2], last_octet);
    const String cand_str = candidate.toString();
    if (cand_str == skip_host) {
      continue;
    }

    WiFiClient probe;
    if (!probe.connect(candidate, port, 120)) {
      continue;
    }
    probe.stop();

    if (fetchSolarData(cand_str.c_str(), port, slave, out)) {
      found_host = cand_str;
      return true;
    }
  }
  return false;
}
