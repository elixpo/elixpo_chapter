# Flappy Lumi

Side-scrolling arcade game for the Falera Badge featuring Lumi the panda. Flap through gaps between scrolling obstacles to climb the scoreboard.

## Controls

| Screen | Buttons | Action |
|---|---|---|
| Intro | `A` or `UP` | Start run and trigger first flap |
| Play | `A` or `UP` | Flap |
| Play | `B` | Pause game |
| Pause | `B` / `A` / `UP` | Resume game |
| Game Over | `A` or `UP` | Return to Intro |
| Any | `HOME` | Exit app (OS launcher) |

## Saved data

High scores are persisted via `oreoOS.state` in `/state/flappy.json`, outside the app folder so scores survive uninstall and reinstall (migrating automatically from legacy `apps/flappy/hiscore.txt` if present).
