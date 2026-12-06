#pragma once

#include <Arduino.h>

#include "solar_modbus.h"

/**
 * POST a decoded SolarData snapshot as JSON to `url` with optional `api_key`.
 * Sets `out_http_code` to the HTTP response code (or negative on client error).
 */
bool uploadSolarData(const SolarData& data, const String& url, const String& api_key,
                     int& out_http_code);
