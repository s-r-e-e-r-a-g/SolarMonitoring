"""Read live solar telemetry from UTL GT-4-GXS1 via MIIGAN Wi-Fi bridge (192.168.1.84:8899)."""

import argparse
import json
import socket
import struct
import time
import urllib.request

DEFAULT_HOST = "192.168.1.84"
DEFAULT_PORT = 8899
DEFAULT_SLAVE = 1

STATUS_MAP = {
    0: "Standby",
    1: "Self-check",
    2: "Normal",
    3: "Warning",
    4: "Fault",
}


def modbus_crc(data: bytes) -> bytes:
    """Compute little-endian Modbus RTU CRC-16."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = ((crc >> 1) ^ 0xA001) if (crc & 1) else (crc >> 1)
    return struct.pack("<H", crc)


def read_holding_registers(sock: socket.socket, slave: int, start: int, count: int) -> list[int]:
    """Send a Modbus RTU FC03 read and validate the CRC-16 response."""
    sock.setblocking(False)
    try:
        while sock.recv(1024):
            pass
    except BlockingIOError:
        pass
    sock.setblocking(True)
    sock.settimeout(1.5)

    pdu = struct.pack(">BBHH", slave, 3, start, count)
    sock.sendall(pdu + modbus_crc(pdu))

    buf = b""
    deadline = time.time() + 1.5
    expected_bytes = count * 2
    while time.time() < deadline:
        chunk = sock.recv(1024)
        if not chunk:
            break
        buf += chunk
        if len(buf) >= 5 and buf[0] == slave and buf[1] == 3 and buf[2] == expected_bytes:
            frame_len = 3 + expected_bytes
            if len(buf) >= frame_len + 2:
                payload = buf[:frame_len]
                if buf[frame_len : frame_len + 2] == modbus_crc(payload):
                    return list(struct.unpack(f">{count}H", payload[3:]))
                raise ValueError("Modbus CRC mismatch")
    raise TimeoutError(f"Timed out reading registers {start}..{start + count - 1}")


def decode_ascii_regs(regs: list[int]) -> str:
    """Decode big-endian 16-bit registers into an ASCII string."""
    raw = b"".join(struct.pack(">H", r) for r in regs)
    return raw.decode("ascii", errors="replace").strip("\x00 ")


def fetch_solar_data(host: str, port: int, slave: int) -> dict:
    """Connect to the Wi-Fi logger and return decoded solar inverter readings."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(4.0)
        sock.connect((host, port))
        time.sleep(0.15)

        id_regs = read_holding_registers(sock, slave, 0, 8)
        status_regs = read_holding_registers(sock, slave, 59, 32)
        pv_regs = read_holding_registers(sock, slave, 109, 2)

    status_code = status_regs[0]  # reg 59
    daily_kwh = round(status_regs[1] * 0.1, 1)  # reg 60
    total_kwh = round(((status_regs[5] << 16) | status_regs[4]) * 0.1, 1)  # reg 63..64
    grid_v = round(status_regs[11] * 0.1, 1)  # reg 70
    grid_a = round(status_regs[17] * 0.1, 1)  # reg 76
    grid_hz = round(status_regs[20] * 0.01, 2)  # reg 79
    ac_power_raw = status_regs[25]  # reg 84 (0.1 W on G03/Deye string, or 1 W depending on scaling)
    temp_c = round((status_regs[31] - 1000) * 0.1, 1)  # reg 90

    pv1_v = round(pv_regs[0] * 0.1, 1)  # reg 109
    pv1_a = round(pv_regs[1] * 0.1, 1)  # reg 110
    pv1_w = round(pv1_v * pv1_a, 1)

    return {
        "serial_number": decode_ascii_regs(id_regs[3:8]),
        "status_code": status_code,
        "status": STATUS_MAP.get(status_code, f"Unknown ({status_code})"),
        "pv1_voltage_v": pv1_v,
        "pv1_current_a": pv1_a,
        "pv1_power_calc_w": pv1_w,
        "grid_voltage_v": grid_v,
        "grid_current_a": grid_a,
        "grid_frequency_hz": grid_hz,
        "ac_power_est_w": round(grid_v * grid_a, 1),
        "reg_84_raw": ac_power_raw,
        "daily_energy_kwh": daily_kwh,
        "total_energy_kwh": total_kwh,
        "inverter_temp_c": temp_c,
    }


def push_to_server(url: str, api_key: str, data: dict) -> None:
    """POST decoded inverter telemetry to the Render/FastAPI ingest endpoint."""
    payload = {
        "serial": data["serial_number"],
        "status_code": data["status_code"],
        "status": data["status"],
        "pv1_v": data["pv1_voltage_v"],
        "pv1_a": data["pv1_current_a"],
        "pv1_w": data["pv1_power_calc_w"],
        "grid_v": data["grid_voltage_v"],
        "grid_a": data["grid_current_a"],
        "grid_hz": data["grid_frequency_hz"],
        "ac_w": round(data["reg_84_raw"] * 0.1, 1),
        "daily_kwh": data["daily_energy_kwh"],
        "total_kwh": data["total_energy_kwh"],
        "temp_c": data["inverter_temp_c"],
    }
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["X-API-Key"] = api_key
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=8.0) as resp:
        resp.read()


def main() -> None:
    parser = argparse.ArgumentParser(description="Read live UTL Solar GT-4-GXS1 metrics.")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--slave", type=int, default=DEFAULT_SLAVE)
    parser.add_argument("--json", action="store_true", help="Output JSON")
    parser.add_argument("--watch", type=float, default=0, help="Poll interval in seconds")
    parser.add_argument("--push-url", default="", help="Optional /api/ingest URL to POST telemetry")
    parser.add_argument("--api-key", default="", help="Optional X-API-Key for --push-url")
    args = parser.parse_args()

    while True:
        data = fetch_solar_data(args.host, args.port, args.slave)
        if args.push_url:
            push_to_server(args.push_url, args.api_key, data)
        if args.json:
            print(json.dumps(data, indent=2))
        else:
            print(
                f"[{time.strftime('%H:%M:%S')}] SN={data['serial_number']} | "
                f"Status={data['status']} | "
                f"PV1={data['pv1_voltage_v']}V {data['pv1_current_a']}A (~{data['pv1_power_calc_w']}W) | "
                f"Grid={data['grid_voltage_v']}V {data['grid_current_a']}A {data['grid_frequency_hz']}Hz (~{data['ac_power_est_w']}VA) | "
                f"Today={data['daily_energy_kwh']}kWh Total={data['total_energy_kwh']}kWh | "
                f"Temp={data['inverter_temp_c']}C"
            )
        if args.watch <= 0:
            break
        time.sleep(args.watch)


if __name__ == "__main__":
    main()
