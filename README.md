# SolarMonitoring (UTL GT-4-GXS1 + ESP32-C3 + Render + MongoDB)

End-to-end solar monitoring stack for the **UTL Solar `GT-4-GXS1`** grid-tie inverter over its MIIGAN Wi-Fi bridge (`192.168.1.84:8899`, Modbus RTU Slave `1`, `9600` baud).

## Architecture
1. **ESP32-C3 Node (`esp32c3_solar/`)**: Polls `192.168.1.84:8899` every 15s and POSTs JSON telemetry to your Render server (`POST /api/ingest`).
2. **Render Server (`server/`)**: FastAPI + MongoDB backend that stores time-series telemetry and serves the live + historical **Solar Observatory** web dashboard (`GET /`).
3. **Local Python CLI (`solar_read.py`)**: Quick local diagnostic and optional uploader from your PC.

## Deploy Server to Render
1. Push this repo to GitHub (`https://github.com/s-r-e-e-r-a-g/SolarMonitoring.git`).
2. On Render: **New + → Blueprint** (uses `render.yaml`), or **New Web Service**:
   - **Root Directory**: `server`
   - **Build Command**: `pip install -r requirements.txt`
   - **Start Command**: `uvicorn app:app --host 0.0.0.0 --port $PORT`
3. Set **Environment Variables** on Render:
   - `MONGODB_URI`: your MongoDB Atlas connection string (`mongodb+srv://...`)
   - `MONGODB_DB`: `solar_monitoring` (optional)
   - `INGEST_API_KEY`: secret string shared with your ESP32-C3
4. Update `esp32c3_solar/include/config.h` with your Wi-Fi password, Render URL, and `INGEST_API_KEY`, then flash with PlatformIO (`pio run -d esp32c3_solar -t upload`).

## Run Server Locally
```powershell
.venv\Scripts\python.exe -m pip install -r server\requirements.txt
$env:MONGODB_URI = "mongodb+srv://..."   # optional; uses in-memory store if omitted
.venv\Scripts\uvicorn.exe app:app --app-dir server --reload --port 8000
```
