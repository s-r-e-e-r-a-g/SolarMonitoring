#pragma once

#include <Arduino.h>

#include "solar_modbus.h"

/**
 * POST a decoded SolarData snapshot as JSON to `url` with optional `api_key`.
 * Sets `out_http_code` to the HTTP response code (or negative on client error).
 */
bool uploadSolarData(const SolarData& data, const String& url, const String& api_key,
                     int& out_http_code);

/**
 * POST a batch of queued SolarData snapshots to `/api/ingest/batch`.
 */
bool uploadSolarBatch(const SolarData* items, size_t count, const String& ingest_url,
                      const String& api_key, int& out_http_code);

/**
 * Send a lightweight GET /api/health keep-alive ping derived from `ingest_url`.
 * Returns true if the server responds with HTTP 2xx.
 */
bool pingRenderHealth(const String& ingest_url, int& out_http_code);

/**
 * Derive the public dashboard root URL from `ingest_url` (e.g. stripping /api/ingest).
 */
String deriveDashboardUrl(const String& ingest_url);
