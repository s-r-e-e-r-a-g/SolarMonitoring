# ESP32-C3 Solar Telemetry Node (UTL GT-4-GXS1)

Polls your inverter's MIIGAN Wi-Fi bridge (`192.168.1.84:8899`, Modbus RTU Slave `1`) over Wi-Fi and POSTs JSON telemetry to your Render server (`/api/ingest`), which stores history in MongoDB and serves the Solar Observatory dashboard.

Includes a built-in **Wi-Fi & Server Setup Dashboard** (`/setup`) saved in NVS flash, plus a live local status page (`/`).

## 1. First-Time Setup (No Code Edits Needed!)
1. After flashing, if the ESP32-C3 cannot connect to Wi-Fi yet, it broadcasts an open Wi-Fi hotspot: **`SolarMonitor-Setup`**.
2. Connect your phone or laptop to **`SolarMonitor-Setup`** and open **`http://192.168.4.1/setup`** (most phones open it automatically).
3. Tap **Scan**, select **`Sreeragam`**, enter your Wi-Fi password, verify the Render URL & API key (pre-filled), and tap **Save & Reboot**.
4. Once connected to your home Wi-Fi, open **`http://solar.local/`** for live status and **`http://solar.local/setup`** to change settings anytime (or use the ESP32's LAN IP).

## 2. Reserve Static IP on Your Router
In your `Sreeragam` router's DHCP reservation table, bind MAC **`A0:9A:52:0B:D7:B3`** to **`192.168.1.84`** so the inverter IP never changes after a power cut.

## 3. Build & Flash (`COM12`)
```powershell
pio run -d esp32c3_solar -t upload
pio device monitor -d esp32c3_solar
```
