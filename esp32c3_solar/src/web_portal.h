#pragma once

#include <Arduino.h>

#include "settings.h"
#include "solar_modbus.h"

constexpr size_t kLocalHistoryCap = 24;
constexpr size_t kRetryQueueCap = 10;

struct LocalHistorySample {
  uint32_t uptime_s = 0;
  float ac_w = 0.0f;
  float pv1_w = 0.0f;
  float grid_v = 0.0f;
  float daily_kwh = 0.0f;
  float temp_c = 0.0f;
};

/**
 * Shared runtime status, counters, local sparkline buffer, and outage retry queue.
 */
struct RuntimeStatus {
  SolarData solar;
  bool ap_active = false;
  bool cloud_ok = false;
  bool keepalive_ok = false;
  int last_http_code = 0;
  int last_keepalive_code = 0;
  unsigned long last_poll_ms = 0;
  unsigned long last_cloud_ok_ms = 0;
  unsigned long last_keepalive_ms = 0;
  unsigned long last_render_touch_ms = 0;
  unsigned long last_inverter_ok_ms = 0;

  uint32_t poll_ok_count = 0;
  uint32_t poll_fail_count = 0;
  uint32_t upload_ok_count = 0;
  uint32_t upload_fail_count = 0;
  uint32_t keepalive_count = 0;

  LocalHistorySample history[kLocalHistoryCap];
  size_t history_head = 0;
  size_t history_count = 0;

  SolarData retry_queue[kRetryQueueCap];
  size_t retry_head = 0;
  size_t retry_count = 0;
};

using ActionCallback = void (*)();

/**
 * Initialize HTTP routes (/, /setup, /api/solar, /api/local-history, /api/poll,
 * /api/ping, /api/reboot, /api/scan, /api/save, /api/reset, /api/ota).
 */
void initWebPortal(AppSettings& cfg, RuntimeStatus& status, bool ap_mode,
                   ActionCallback on_poll_now, ActionCallback on_ping_now);

/**
 * Service incoming HTTP and captive-portal DNS requests.
 */
void handleWebPortal(bool ap_mode);
