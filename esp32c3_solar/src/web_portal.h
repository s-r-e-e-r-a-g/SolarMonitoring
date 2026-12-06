#pragma once

#include <Arduino.h>

#include "settings.h"
#include "solar_modbus.h"

/**
 * Shared runtime status exposed on the ESP32-C3 local web dashboard.
 */
struct RuntimeStatus {
  SolarData solar;
  bool ap_active = false;
  bool cloud_ok = false;
  int last_http_code = 0;
  unsigned long last_poll_ms = 0;
  unsigned long last_cloud_ok_ms = 0;
};

/**
 * Initialize HTTP routes (/, /setup, /api/solar, /api/scan, /api/save, /api/reset).
 */
void initWebPortal(AppSettings& cfg, RuntimeStatus& status, bool ap_mode);

/**
 * Service incoming HTTP and captive-portal DNS requests.
 */
void handleWebPortal(bool ap_mode);
