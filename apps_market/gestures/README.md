# Gestures

Settings screen for the Falera Badge's MPU-6050 IMU gesture shortcuts, opened from **Settings → Gestures**. Enable the master switch or individual gestures (`Tap`, `Double Tap`, `Flip Up`, `Hard Shake`), and choose which shortcut `Flip Up` launches.

## Controls

| Screen | Buttons | Action |
|---|---|---|
| Gestures | `UP` / `DOWN` | Select row (`Gestures`, `Tap`, `Double Tap`, `Flip Up`, `Action`, `Hard Shake`) |
| Gestures | `A` | Toggle `ON` / `OFF`, or cycle `Flip Up` action (`Apps` / `Notifs` / `WiFi` / `BT` / `Camera`) |
| Gestures | `HOME` | Return to Settings |

`B` is intentionally unbound here; `HOME` returns to Settings, matching the on-screen hint. Each change immediately updates the `oreoOS.gestures` engine (`apply_settings()`) so IMU power settings take effect right away.

## Saved data

Settings live in OS preferences (`/state/os.json` via `settings_get` / `settings_set`) under `gestures_enabled`, `gesture_tap`, `gesture_double_tap`, `gesture_flip_up`, `gesture_flip_up_action`, and `gesture_hard_shake`.
