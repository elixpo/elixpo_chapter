# Snake

Classic grid Snake for the Falera Badge. Move around the 32×19 arena eating bamboo dots to grow longer and speed up with every bite, without hitting a wall or yourself.

## Controls

| Screen | Buttons | Action |
|---|---|---|
| Intro | `A` | Start game |
| Play | `UP` / `DOWN` / `LEFT` / `RIGHT` | Steer snake (180-deg reversals ignored) |
| Play | `B` | Pause game |
| Pause | `B` | Resume game |
| Game Over | `A` | Return to Intro |
| Any | `HOME` | Exit app (OS launcher) |

## Saved data

High scores are persisted via `oreoOS.state` in `/state/snake.json`, outside the app folder so scores survive uninstall and reinstall (migrating automatically from legacy `apps/snake/hiscore.txt` if present).
