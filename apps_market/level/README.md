# Level

Spirit level for the Falera Badge using the onboard MPU-6050 IMU.

Lay the badge flat for a 2-axis circular bubble level (green inside `+/- 0.5 deg`),
or rest an edge against a shelf or frame to switch automatically to a 1-axis
horizontal bar level.

## Controls

| Screen | Buttons | Action |
|---|---|---|
| Level | `A` (short press) | Hold / release reading |
| Level | `A` (long press, 0.7 s) | Start 180-deg calibration |
| Level | `B` / `HOME` | Exit app |
| Calibrate | `A` | Capture reading (step 1 of 2, then 2 of 2) |
| Calibrate | `B` | Cancel back to Level |

`BTN_SELECT` is an alias for `BTN_A` on Falera hardware, so `A` handles Hold on
release and Calibration on long press. Touch-to-hold and speaker level beep are
not implemented yet because FaleraOS does not have XPT2046 touch (`#154`) or
speaker audio drivers yet.

## Calibration

1. Hold `A` for ~0.7 s to enter **Calibrate**.
2. Lay the badge flat on any steady surface and press `A` for reading 1.
3. Rotate the badge `180 deg` in-plane on the same spot and press `A` for reading 2.

The two readings average out the surface slope and store the sensor offset in
`/state/level.json` via `oreoOS.state`.
