# Falera Badge firmware

The badge runs **MicroPython 1.28.0**, built with **ESP-IDF 5.5.1** as the
out-of-tree board [`OREO_BADGE`](../firmware/boards/OREO_BADGE/), with two
native modules added. FaleraOS is Python on the badge's filesystem, on top of
this firmware.

Most changes don't need a firmware build: OS and app updates only replace the
Python files (see [deploying](USB.md#deploying-and-reflashing-from-a-checkout)).
Build the firmware when you change something under [`firmware/`](../firmware/).

A ready-built image is in the repository at
`oreoWare/firmware/OREO_BADGE-v1.28.0.bin`, so you can
[flash](#flashing) without building.

---

## What is in the image

### Native modules

| Module | What it does | Source |
|---|---|---|
| `_oreo_ir` | Records the IR receiver's envelope with the ESP32-S3's RMT peripheral, at 1 µs resolution | [`firmware/usermods/oreo_ir/`](../firmware/usermods/oreo_ir/) |
| `_oreo_rv565` | Inflates RV565 video frames and plays the boot splash | [`firmware/usermods/oreo_rv565/`](../firmware/usermods/oreo_rv565/) |

The RV565 library core is copied into the tree; see
[`VENDORED.md`](../firmware/usermods/oreo_rv565/rv565/VENDORED.md) before you
update it.

### Board settings

| Setting | Value |
|---|---|
| Chip and memory | ESP32-S3 N16R8: 16 MiB flash (QIO, 80 MHz), 8 MiB octal PSRAM |
| USB ID | `303a:83ec`, "Elixpo" / "Falera Badge" ([USB.md](USB.md)) |
| Network hostname | `falera` |
| REPL | native USB and UART |

These are set in
[`mpconfigboard.h`](../firmware/boards/OREO_BADGE/mpconfigboard.h),
[`mpconfigboard.cmake`](../firmware/boards/OREO_BADGE/mpconfigboard.cmake) and
[`sdkconfig.board`](../firmware/boards/OREO_BADGE/sdkconfig.board).

### Partition table

From
[`partitions-oreo-badge.csv`](../firmware/boards/OREO_BADGE/partitions-oreo-badge.csv):

| Name | Offset | Size | Holds |
|---|---|---|---|
| `nvs` | `0x9000` | `0x6000` (24 KiB) | ESP-IDF's key-value storage |
| `phy_init` | `0xf000` | `0x1000` (4 KiB) | radio calibration data |
| `factory` | `0x10000` | `0x240000` (2.25 MiB) | MicroPython and the native modules |
| `vfs` | `0x250000` | `0xdb0000` (about 13.7 MiB) | FaleraOS, apps and your files |

There are no ESP-IDF OTA partitions. Over-the-air updates replace files in
`vfs` and never touch the firmware.

---

## Building

The build script is written for Linux.

You need `git`, `make`, `strings` (from binutils), Python 3.9 or newer
installed outside a virtual environment, and the
[system packages ESP-IDF requires](https://docs.espressif.com/projects/esp-idf/en/v5.5.1/esp32s3/get-started/linux-macos-setup.html).

```bash
./build-firmware
```

The script:

1. clones ESP-IDF 5.5.1 and MicroPython 1.28.0 into `~/esp` if they are not
   there, and installs the ESP-IDF tools for the ESP32-S3;
2. builds `mpy-cross` and then the firmware, with the native modules;
3. checks that the image contains both modules and the board's name, and that
   `vfs` reaches the end of the 16 MiB flash;
4. copies the image to `oreoWare/firmware/OREO_BADGE-v1.28.0.bin`, replacing
   the one there.

A normal build doesn't touch a connected badge. The first one takes much longer
than later ones, because it downloads the toolchain.

| Option | What it does |
|---|---|
| `--clean` | Cleans the build directory first |
| `--no-copy` | Leaves `oreoWare/firmware/` unchanged |
| `--jobs <count>` | Sets the number of parallel build jobs |
| `--flash` | After building, erases the badge and installs firmware and FaleraOS |
| `--port <device>` | Serial port for `--flash` (default `/dev/ttyACM0`) |
| `--flash-baud <rate>` | Flashing speed (default 921600) |

To use checkouts you already have, set `OREO_IDF_DIR` and
`OREO_MICROPYTHON_DIR`. Each must be at the exact release tag above.
`OREO_ESP_ROOT` changes the parent folder from `~/esp`, and
`OREO_FIRMWARE_PYTHON` picks the Python used to set up ESP-IDF.

---

## Flashing

> **Flashing this way erases everything on the badge,** including photos,
> documents and Store apps.

Connect the port labelled **USB**, then from the repository root:

```bash
python3 -m venv .venv
.venv/bin/pip install esptool mpremote
./deploy --full
```

`./deploy --full` erases the flash, writes the image from `oreoWare/firmware/`,
waits for MicroPython to start and installs FaleraOS. Add
`--port <device>` if the badge is not `/dev/ttyACM0`. There must be exactly one
firmware image in that folder.

To build and flash in one step: `./build-firmware --flash`.

### Firmware only, with esptool

Use `esptool` 5 or newer (older versions spell these commands with
underscores). The image starts at offset `0` and includes the bootloader and
partition table.

```bash
.venv/bin/python -m esptool --chip esp32s3 --port /dev/ttyACM0 erase-flash
.venv/bin/python -m esptool --chip esp32s3 --port /dev/ttyACM0 write-flash 0 oreoWare/firmware/OREO_BADGE-v1.28.0.bin
```

The badge then has MicroPython but no FaleraOS. Install it with:

```bash
./deploy --board --clean --no-bump
```

---

## If something goes wrong

| Problem | What to do |
|---|---|
| `esptool` cannot connect | Hold **BOOT**, tap **RST**, release **BOOT**, then run the command again |
| The port is busy | Close serial monitors, `falera logs` and `mpremote` |
| `partition table has no vfs partition reaching the end of 16 MiB` | The build configuration is stale: `./build-firmware --clean` |
| `no standalone Python 3.9+ found` | Set `OREO_FIRMWARE_PYTHON` to a Python outside any virtual environment |
| `ESP-IDF v5.5.1 is required` or `MicroPython v1.28.0 is required` | The checkout is at another version: check out the tag, or point the variable elsewhere |
| MicroPython does not appear after flashing | Press **RST**, then `./deploy --board --clean --no-bump` |

More USB help is in [USB.md](USB.md#troubleshooting).
