#pragma once

#include <Arduino.h>

/**
 * Decoded live telemetry from the UTL GT-4-GXS1 solar inverter.
 */
struct SolarData {
  bool valid = false;
  char serial[16] = {0};
  uint16_t status_code = 0;
  float pv1_v = 0.0f;
  float pv1_a = 0.0f;
  float pv1_w = 0.0f;
  float grid_v = 0.0f;
  float grid_a = 0.0f;
  float grid_hz = 0.0f;
  float ac_w = 0.0f;
  float daily_kwh = 0.0f;
  float total_kwh = 0.0f;
  float temp_c = 0.0f;
};

/**
 * Return a human-readable status label for a Deye/UTL status code.
 */
const char* solarStatusText(uint16_t code);

/**
 * Poll the solar Wi-Fi bridge over TCP using Modbus RTU FC03 and populate `out`.
 */
bool fetchSolarData(const char* host, uint16_t port, uint8_t slave, SolarData& out);
