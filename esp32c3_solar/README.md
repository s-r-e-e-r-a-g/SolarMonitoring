# ESP32-C3 Solar Telemetry Node (UTL GT-4-GXS1)

Polls your inverter's MIIGAN Wi-Fi bridge (`192.168.1.84:8899`, Modbus RTU Slave `1`) over Wi-Fi and POSTs JSON telemetry to your Render server (`/api/ingest`), which stores history in MongoDB and serves the Solar Observatory dashboard.

## Features
- **10-Minute Render Keep-Alive**: When the inverter is sleeping at night/idle, sends `GET /api/health` every 10 minutes (`keepalive_s = 600`) so Render Free Tier never sleeps.
- **Live `http://solar-monitor.local/` Dashboard**: Auto-updating 5s telemetry, inline 24-sample power sparkline, Wi-Fi RSSI, uptime, free heap, poll/upload counters, and one-click `Poll Now`, `Ping Render Now`, and `Reboot` actions.
- **Outage Retry Queue**: Buffers up to 10 readings in RAM if internet/Render drops and flushes them automatically once back online.
- **Captive Portal & Wireless OTA (`/setup`)**: Configure Wi-Fi, inverter IP/port, Render URL/key, keep-alive interval, and upload new `firmware.bin` builds wirelessly via Web OTA.

## 1. First-Time Setup
1. If not connected to Wi-Fi yet, join **`SolarMonitor-Setup`** and open **`http://192.168.4.1/setup`**.
2. Tap **Scan**, select **`Sreeragam`**, enter your Wi-Fi password, and tap **Save & Reboot**.
3. Once connected, open **`http://solar-monitor.local/`** for live status or **`http://solar-monitor.local/setup`** for settings & wireless OTA.

## 2. Build & Flash (`COM12`)
```powershell
pio run -d esp32c3_solar -t upload
pio device monitor -d esp32c3_solar
```
