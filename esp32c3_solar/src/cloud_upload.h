#pragma once

#include "solar_modbus.h"

/**
 * POST a decoded SolarData snapshot as JSON to SERVER_INGEST_URL.
 * Returns true if the server returned HTTP 2xx.
 */
bool uploadSolarData(const SolarData& data);
