# Direct Hardware Imports in `oreoOS/` and `apps/`

Recorded against `main` @ `74bb85b` (line numbers may drift as `main` advances).

Modules importing `machine` or `oreoWare` directly instead of going through `oreoOS/api.py` (collected via `grep`).

| Module | What it imports | What it uses it for | Line numbers |
| :--- | :--- | :--- | :--- |
| `oreoOS/ota.py` | `oreoWare` (`wifi`) | Checks `wifi.is_connected()` and `wifi.is_metered()` during OTA | 957–958, 961 |
| `oreoOS/splash.py` | `oreoWare` (`pins`) | Reads `pins.DISPLAY_CS`, `pins.DISPLAY_DC`, and `pins.DISPLAY_BAUD` for display config | 673–675 |
| `oreoOS/netsvc.py` | `oreoWare` (`wifi`), `machine` | Drives Wi-Fi state/auto-connect (`auto_tick`, `is_connected`, `link_seq`, `ip`, `is_radio_on`, `list_saved`, `auto_state`); checks `machine.BROWNOUT_RESET` vs `machine.reset_cause()` | 83, 123–125, 208–221, 245, 253, 291–292, 487–492 |
| `oreoOS/github.py` | `oreoWare` (`wifi`) | Checks `wifi.is_connected()` | 44–45 |
| `oreoOS/home.py` | `oreoWare` (`wifi as _w`, `bt as _b`) | Checks `_w.is_connected()` and `_b.is_active()` for status cache | 92–94 |
| `oreoOS/power.py` | `machine`, `oreoWare` (`pins`) | Configures `machine.Pin` button inputs/pull-ups (`pins.BTN_*`), calls `machine.deepsleep()`, and checks `machine.reset_cause() == machine.DEEPSLEEP_RESET` | 4, 6, 8, 79, 101–107, 167, 175–180, 184, 191, 194 |
| `oreoOS/entry.py` | `oreoWare.display` (`Display`), `machine` | Instantiates `Display()` and calls `machine.reset()` | 42, 44, 81–82 |
| `oreoOS/widgets.py` | `oreoWare` (`wifi as _w`) | Reads `_w.rssi()` and `_w.is_metered()` for link state cache | 67–68, 73, 77 |
| `oreoOS/notif_panel.py` | `oreoWare` (`wifi`, `bt`) | Reads/controls Wi-Fi (`is_connected`, `is_radio_on`, `ssid`, `radio_off`, `disconnect`, `radio_on`, `auto_begin`, `connect_from_config`) and BT (`is_active`, `set_active`, `is_busy`) | 154–166, 584–637, 652–661, 926–932 |
| `oreoOS/timeutil.py` | `oreoWare` (`wifi`), `machine` | Checks `wifi.is_connected()`; reads/sets `machine.RTC().datetime(...)` | 154–157, 167, 173, 186 |
| `oreoOS/usbhost.py` | `machine` (`mem32`) | Imports `mem32` into `_mem` | 55, 65–66 |
| `oreoOS/store.py` | `oreoWare` (`wifi`) | Checks `bool(wifi.is_connected())` | 465–466 |
| `oreoOS/hostui.py` | `machine` (`Pin`, `SPI`), `oreoWare` (`pins`, `_st7789.ST7789`) | Initializes `SPI` (`pins.DISPLAY_BAUD`, `pins.DISPLAY_SCK`, `pins.DISPLAY_MOSI`), `Pin` display control pins (`DISPLAY_DC`, `DISPLAY_CS`, `DISPLAY_RESET`, `DISPLAY_BL`), and `ST7789` | 84–93 |
| `oreoOS/gestures.py` | `oreoWare` (`imu as _imu_mod`) | Calls `_imu_mod.detect()` when `os_obj._imu` is not already cached | 81, 84–90 |
| `oreoOS/launcher.py` | `oreoWare` (`bt as _bt`, `bt`, `os.OS`), `machine` | Calls `_bt.watchdog_tick()`, constructs `OS()`, calls `machine.reset()`, and initializes `bt` via `bt.init_from_config()` | 761–762, 1177, 1185, 1237–1238, 1273–1276 |
| `oreoOS/pair_prompt.py` | `oreoWare` (`bt`) | Calls `bt.peek_pair_prompt()`, `bt.accept_pair_prompt()`, and `bt.reject_pair_prompt()` | 52–53, 74–75, 83–84 |
| `apps/wifi/src/app.py` | `oreoWare` (`wifi`) | Assigns `self._wifi = wifi`, uses `wifi.CONN_*` / `wifi.debug_dump()`, and calls `self._wifi` methods (`info`, `get_power_mode`, `list_saved`, `connect_target`, `POWER_MODES`, `set_power_mode`, `scan_seq`, `get_saved`, `set_priority`, `remove_saved`, `add_saved`, `connect_begin`, `connect_cancel`, `connect_last_code`, `classify_status`, `status_name`, `scan_poll`, `scan_busy`, `connect_poll`, `speed_test`, `ping`, `nearby`, `signal_level`, `connect_elapsed_ms`, `connect_timeout_ms`) | 140–141, 172, 200–1000, 1037 |
| `apps/updates/src/app.py` | `machine` | Calls `machine.reset()` | 443–444 |
| `apps/settings/src/app.py` | `oreoWare` (`wifi as _w`, `bt as _b`), `machine` | Stores `self._wifi = _w` and `self._bt = _b`, calls `self._wifi` methods (`auto_begin`, `radio_off`, `disconnect`, `is_connected`), checks `self._bt.is_active()`, and calls `machine.reset()` | 149–151, 234–241, 341–342, 416–419, 470 |
| `apps/about/src/info.py` | `machine`, `oreoWare` (`wifi`) | Computes CPU MHz via `machine.freq() // 1000000`; reads `wifi.is_connected()`, `wifi.ip()`, and `wifi.ssid()` | 94–95, 112–115 |
