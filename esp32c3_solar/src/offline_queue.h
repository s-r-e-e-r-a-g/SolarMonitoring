#pragma once

#include <Arduino.h>

#include "solar_modbus.h"

constexpr size_t kMaxOfflineRecords = 6000;

/**
 * Mount LittleFS and load the persistent offline queue state.
 */
bool initOfflineQueue();

/**
 * Persist a reading to flash when internet/server upload fails.
 */
bool pushOfflineReading(const SolarData& d);

/**
 * Read up to `max_items` queued readings from the head of the flash queue.
 * Returns the number of items copied into `out_items`.
 */
size_t peekOfflineBatch(SolarData* out_items, size_t max_items);

/**
 * Remove `count` acknowledged readings from the head of the flash queue.
 */
void popOfflineBatch(size_t count);

/**
 * Return the current number of readings stored in the flash queue.
 */
size_t offlineQueueCount();
