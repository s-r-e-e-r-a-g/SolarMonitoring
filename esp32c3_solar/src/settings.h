#pragma once

#include <Arduino.h>

/**
 * Persistent device configuration stored in ESP32 NVS (Preferences).
 */
struct AppSettings {
  String wifi_ssid;
  String wifi_pass;
  String inverter_host;
  uint16_t inverter_port;
  uint8_t inverter_slave;
  uint32_t poll_interval_s;
  uint32_t keepalive_s;
  String server_url;
  String api_key;
};

/**
 * Load settings from NVS, falling back to compile-time defaults when unset.
 */
void loadSettings(AppSettings& cfg);

/**
 * Persist updated settings into NVS.
 */
void saveSettings(const AppSettings& cfg);

/**
 * Erase all stored settings in NVS.
 */
void clearSettings();
