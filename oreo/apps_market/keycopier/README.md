# Key Copier

1:1 pin-tumbler key gauge and bitting recorder for the Falera Badge. Lay a
physical key over the drawing on the screen, match each cut depth with the
D-pad, and read or save the bitting code.

Only copy keys you own or have permission to copy. This app only displays and
records bitting codes; it does not cut anything.

## Controls

| Screen | Buttons | Action |
|---|---|---|
| Measure | `LEFT` / `RIGHT` | Select a cut |
| Measure | `UP` / `DOWN` | Step cut depth up / down |
| Measure | `C` | Switch format (`KW1` / `SC1`, keeps unsaved cuts) |
| Measure | `A` | Open menu (`Save code` / `Saved keys` / `Calibrate`) |
| Measure | `B` | Back / exit app |
| Menu | `UP` / `DOWN` | Move selection |
| Menu | `A` | Open selected screen |
| Menu | `B` | Back to Measure |
| Name Key | `LEFT` / `RIGHT` | Move cursor |
| Name Key | `UP` / `DOWN` | Pick character (`A-Z`, `0-9`, `-`, space) |
| Name Key | `C` (twice) | Arm and clear label |
| Name Key | `A` / `B` | Save / back to Measure |
| Calibrate | `LEFT` / `RIGHT` | Adjust scale (`px/mm`) |
| Calibrate | `UP` / `DOWN` | Pick reference length (`20-35 mm` or `53.98 mm` card height) |
| Calibrate | `C` | Toggle `2.8"` PCB / `2.0"` breadboard preset |
| Calibrate | `A` | Save scale and return to Measure |
| Calibrate | `B` | Back to Measure |
| Saved Keys | `UP` / `DOWN` | Move selection |
| Saved Keys | `A` | Load key into Measure |
| Saved Keys | `C` (twice) | Arm and delete selected key |
| Saved Keys | `B` | Back to Measure |

On Falera hardware `BTN_SELECT` is an alias for `BTN_A`, so format switching
uses `C`. Double-tapping `C` opens the notification panel; destructive `C`
actions take a second press so opening the panel never clears a label or deletes
a key. Dragging cuts by touch on the 2.8" PCB is not implemented yet because
FaleraOS does not have an XPT2046 driver yet (`#154`).

## Calibration

The 2.8" PCB (`57.6 x 43.2 mm`) and 2.0" breadboard (`40.8 x 30.6 mm`) panels
have different pixel densities. In **Calibrate**, hold a mm ruler (or a
credit card's `53.98 mm` short edge on the 2.8" screen) against the bar,
adjust with `LEFT`/`RIGHT`, and press `A` to save to `/state/keycopier.json`.

## Key formats

Defined in `src/formats.py`:

- **Kwikset `KW1`** (5-pin): shoulder-to-pin-1 `0.247"`, spacing `0.150"`,
  depths `1-7` from `0.329"` in `-0.023"` steps, blade height `0.335"`, blade
  length `1.125"`, 90 deg cut angle (`0.084"` root flat).
  Source: [LockWiki Kwikset](https://www.lockwiki.com/index.php/Kwikset)
- **Schlage `SC1`** (5-pin): shoulder-to-pin-1 `0.231"`, spacing `0.156"`,
  depths `0-9` from `0.335"` in `-0.015"` steps, blade height `0.343"`, blade
  length `1.0625"`, 100 deg cut angle (`0.031"` root flat).
  Source: [LockWiki Schlage](https://www.lockwiki.com/index.php/Schlage) / [LSA Michigan Schlage Key Bitting Specs](https://www.lsamichigan.org/Tech/Schlage%20Key%20Bitting%20Specs.pdf)
