# ESP32-C3 Solar Telemetry Node (UTL GT-4-GXS1)

Polls your inverter's MIIGAN Wi-Fi bridge (`192.168.1.84:8899`, Modbus RTU Slave `1`) over Wi-Fi every 15 seconds and POSTs JSON telemetry to your Render server (`/api/ingest`), which stores history in MongoDB and serves the web dashboard.

It also hosts a local fallback status page on `http://<esp32-ip>/` and JSON at `http://<esp32-ip>/api/solar`.

## 1. Reserve Static IP on Your Router
In your `Sreeragam` router's DHCP reservation table, bind MAC **`A0:9A:52:0B:D7:B3`** to **`192.168.1.84`** so the inverter IP never changes after a power cut.

## 2. Configure & Flash
1. Edit [`include/config.h`](include/config.h):
   - Set `WIFI_PASSWORD` for `Sreeragam`.
   - Set `SERVER_INGEST_URL` to `https://<your-render-service>.onrender.com/api/ingest`.
   - Set `INGEST_API_KEY` to match the `INGEST_API_KEY` environment variable on Render.
2. *(ESP32-C3 SuperMini users)*: If your board uses native USB without a UART bridge chip, uncomment the `build_flags` lines in [`platformio.ini`](platformio.ini).
3. Flash and monitor over USB:
   ```powershell
   pio run -d esp32c3_solar -t upload
   pio device monitor -d esp32c3_solar
   ```
