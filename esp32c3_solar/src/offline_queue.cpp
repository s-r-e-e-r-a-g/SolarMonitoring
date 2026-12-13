#include "offline_queue.h"

#include <FS.h>
#include <LittleFS.h>

namespace {

constexpr const char* kQueuePath = "/queue.bin";
constexpr const char* kHeadPath = "/qhead.bin";
constexpr uint32_t kRecordMagic = 0x534F4C32UL;

struct __attribute__((packed)) QueuedRecord {
  uint32_t magic;
  uint32_t ts;
  uint16_t status_code;
  uint16_t reserved;
  uint32_t fault_w1;
  uint32_t fault_w2;
  float pv1_v;
  float pv1_a;
  float pv1_w;
  float pv2_v;
  float pv2_a;
  float pv2_w;
  float grid_v;
  float grid_a;
  float grid_hz;
  float ac_w;
  float daily_kwh;
  float total_kwh;
  float temp_c;
  char serial[16];
};

bool g_fs_ready = false;
uint32_t g_head_offset = 0;
uint32_t g_file_size = 0;

void saveHeadOffset(uint32_t offset) {
  File f = LittleFS.open(kHeadPath, FILE_WRITE);
  if (f) {
    f.write(reinterpret_cast<const uint8_t*>(&offset), sizeof(offset));
    f.close();
  }
}

uint32_t loadHeadOffset() {
  if (!LittleFS.exists(kHeadPath)) {
    return 0;
  }
  File f = LittleFS.open(kHeadPath, FILE_READ);
  if (!f) {
    return 0;
  }
  uint32_t offset = 0;
  if (f.size() == sizeof(offset)) {
    f.read(reinterpret_cast<uint8_t*>(&offset), sizeof(offset));
  }
  f.close();
  return offset;
}

void compactOldest() {
  // Drop the oldest 25% of queued records when flash queue reaches capacity.
  const size_t total_rec = g_file_size / sizeof(QueuedRecord);
  const size_t head_rec = g_head_offset / sizeof(QueuedRecord);
  const size_t keep_start_rec = head_rec + (total_rec - head_rec) / 4;
  const uint32_t copy_from = static_cast<uint32_t>(keep_start_rec * sizeof(QueuedRecord));

  File src = LittleFS.open(kQueuePath, FILE_READ);
  File dst = LittleFS.open("/queue.tmp", FILE_WRITE);
  if (src && dst && copy_from < g_file_size) {
    src.seek(copy_from);
    uint8_t buf[512];
    while (src.available() > 0) {
      const size_t n = src.read(buf, sizeof(buf));
      if (n == 0) break;
      dst.write(buf, n);
    }
  }
  if (src) src.close();
  if (dst) dst.close();

  LittleFS.remove(kQueuePath);
  if (LittleFS.exists("/queue.tmp")) {
    LittleFS.rename("/queue.tmp", kQueuePath);
  }
  g_head_offset = 0;
  saveHeadOffset(0);
  File f = LittleFS.open(kQueuePath, FILE_READ);
  g_file_size = f ? static_cast<uint32_t>(f.size()) : 0;
  if (f) f.close();
}

QueuedRecord toRecord(const SolarData& d) {
  QueuedRecord rec{};
  rec.magic = kRecordMagic;
  rec.ts = d.ts;
  rec.status_code = d.status_code;
  rec.fault_w1 = d.fault_w1;
  rec.fault_w2 = d.fault_w2;
  rec.pv1_v = d.pv1_v;
  rec.pv1_a = d.pv1_a;
  rec.pv1_w = d.pv1_w;
  rec.pv2_v = d.pv2_v;
  rec.pv2_a = d.pv2_a;
  rec.pv2_w = d.pv2_w;
  rec.grid_v = d.grid_v;
  rec.grid_a = d.grid_a;
  rec.grid_hz = d.grid_hz;
  rec.ac_w = d.ac_w;
  rec.daily_kwh = d.daily_kwh;
  rec.total_kwh = d.total_kwh;
  rec.temp_c = d.temp_c;
  strlcpy(rec.serial, d.serial, sizeof(rec.serial));
  return rec;
}

SolarData fromRecord(const QueuedRecord& rec) {
  SolarData d{};
  d.valid = true;
  d.ts = rec.ts;
  d.status_code = rec.status_code;
  d.fault_w1 = rec.fault_w1;
  d.fault_w2 = rec.fault_w2;
  d.pv1_v = rec.pv1_v;
  d.pv1_a = rec.pv1_a;
  d.pv1_w = rec.pv1_w;
  d.pv2_v = rec.pv2_v;
  d.pv2_a = rec.pv2_a;
  d.pv2_w = rec.pv2_w;
  d.grid_v = rec.grid_v;
  d.grid_a = rec.grid_a;
  d.grid_hz = rec.grid_hz;
  d.ac_w = rec.ac_w;
  d.daily_kwh = rec.daily_kwh;
  d.total_kwh = rec.total_kwh;
  d.temp_c = rec.temp_c;
  strlcpy(d.serial, rec.serial, sizeof(d.serial));
  return d;
}

}  // namespace

bool initOfflineQueue() {
  if (!LittleFS.begin(true)) {
    Serial.println("LittleFS mount failed; flash queue disabled.");
    g_fs_ready = false;
    return false;
  }
  g_fs_ready = true;
  if (LittleFS.exists(kQueuePath)) {
    File f = LittleFS.open(kQueuePath, FILE_READ);
    g_file_size = f ? static_cast<uint32_t>(f.size()) : 0;
    if (f) f.close();
  } else {
    g_file_size = 0;
  }
  g_head_offset = loadHeadOffset();
  if (g_head_offset >= g_file_size || (g_head_offset % sizeof(QueuedRecord)) != 0) {
    if (g_file_size > 0 && g_head_offset >= g_file_size) {
      LittleFS.remove(kQueuePath);
      g_file_size = 0;
    }
    g_head_offset = 0;
    saveHeadOffset(0);
  }
  Serial.printf("LittleFS queue ready: %u buffered readings\n",
                static_cast<unsigned int>(offlineQueueCount()));
  return true;
}

bool pushOfflineReading(const SolarData& d) {
  if (!g_fs_ready) {
    return false;
  }
  if (offlineQueueCount() >= kMaxOfflineRecords) {
    compactOldest();
  }
  File f = LittleFS.open(kQueuePath, FILE_APPEND);
  if (!f) {
    return false;
  }
  const QueuedRecord rec = toRecord(d);
  const size_t written = f.write(reinterpret_cast<const uint8_t*>(&rec), sizeof(rec));
  f.close();
  if (written != sizeof(rec)) {
    return false;
  }
  g_file_size += sizeof(rec);
  return true;
}

size_t peekOfflineBatch(SolarData* out_items, size_t max_items) {
  if (!g_fs_ready || out_items == nullptr || max_items == 0 || g_head_offset >= g_file_size) {
    return 0;
  }
  File f = LittleFS.open(kQueuePath, FILE_READ);
  if (!f) {
    return 0;
  }
  f.seek(g_head_offset);
  size_t count = 0;
  while (count < max_items && f.available() >= static_cast<int>(sizeof(QueuedRecord))) {
    QueuedRecord rec{};
    if (f.read(reinterpret_cast<uint8_t*>(&rec), sizeof(rec)) != sizeof(rec)) {
      break;
    }
    if (rec.magic != kRecordMagic) {
      // Skip corrupted tail and reset cleanly.
      break;
    }
    out_items[count++] = fromRecord(rec);
  }
  f.close();
  return count;
}

void popOfflineBatch(size_t count) {
  if (!g_fs_ready || count == 0) {
    return;
  }
  const uint32_t advance = static_cast<uint32_t>(count * sizeof(QueuedRecord));
  if (g_head_offset + advance >= g_file_size) {
    LittleFS.remove(kQueuePath);
    g_head_offset = 0;
    g_file_size = 0;
    saveHeadOffset(0);
    return;
  }
  g_head_offset += advance;
  saveHeadOffset(g_head_offset);
  // Reclaim flash space once head passes 256 KB so file never grows unbounded.
  if (g_head_offset >= 262144UL) {
    File src = LittleFS.open(kQueuePath, FILE_READ);
    File dst = LittleFS.open("/queue.tmp", FILE_WRITE);
    if (src && dst) {
      src.seek(g_head_offset);
      uint8_t buf[512];
      while (src.available() > 0) {
        const size_t n = src.read(buf, sizeof(buf));
        if (n == 0) break;
        dst.write(buf, n);
      }
    }
    if (src) src.close();
    if (dst) dst.close();
    LittleFS.remove(kQueuePath);
    if (LittleFS.exists("/queue.tmp")) {
      LittleFS.rename("/queue.tmp", kQueuePath);
    }
    g_head_offset = 0;
    saveHeadOffset(0);
    File f = LittleFS.open(kQueuePath, FILE_READ);
    g_file_size = f ? static_cast<uint32_t>(f.size()) : 0;
    if (f) f.close();
  }
}

size_t offlineQueueCount() {
  if (!g_fs_ready || g_file_size <= g_head_offset) {
    return 0;
  }
  return (g_file_size - g_head_offset) / sizeof(QueuedRecord);
}
