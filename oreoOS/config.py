def _load_env():
    env = {}
    for fname in (".env", ".env.local"):
        try:
            with open(fname) as f:
                text = f.read()
        except OSError:
            continue
        for line in text.splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, _, v = line.partition("=")
                v = v.strip()
                # The committed .env is SOPS-encrypted. Without a key every
                # value is an `ENC[...]` string; treat it as unset rather than
                # flashing ciphertext as a WiFi name or API key.
                if v.startswith("ENC["):
                    continue
                env[k.strip()] = v
    return env

_env = _load_env()

# OS version. tools/deploy.py auto-bumps the PATCH number on every push.
# The literal MUST stay on its own line as `VERSION = "vN.N.N"` — the
# deploy regex relies on that exact format to rewrite in place.
VERSION           = "v2.0.1"
# ISO-date stamp of the current VERSION. Updated by tools/release.py
# (or by hand for hot-fix builds). Shown on the Updates page as the
# "Latest stable as of …" line when no newer release is available.
RELEASE_DATE      = "2026-11-07"

def _float_or_none(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


# The owner's profile. Blank by default so a badge never shows someone
# else's GitHub, name, location or clock. Set them in .env.local (see
# .env.example) before deploying, or on the badge in /profile.json, which
# wins over these (oreoOS/profile.py; docs/PROFILE.md).
GITHUB_USER       = _env.get("GITHUB_USER", "")
DISPLAY_NAME      = _env.get("DISPLAY_NAME", "")
# .env.local names it DISPLAY_DESIGNATION; DESIGNATION is the older name.
DESIGNATION       = _env.get("DISPLAY_DESIGNATION") or _env.get("DESIGNATION", "")
WEATHER_LAT       = _float_or_none(_env.get("WEATHER_LAT"))
WEATHER_LON       = _float_or_none(_env.get("WEATHER_LON"))
WEATHER_NAME      = _env.get("WEATHER_NAME", "")
BT_AUTO_ENABLE    = False
TIMEZONE_OFFSET   = _float_or_none(_env.get("TIMEZONE_OFFSET")) or 0

def _split_csv_keep(s):
    """Comma-separated env value → trimmed list, keeping empty entries in place."""
    return [p.strip() for p in (s or "").split(",")]


# WIFI_SSID and WIFI_PASSWORD in .env are comma-separated lists paired
# by index first; entries with a blank SSID are skipped along with their
# corresponding password slot so SSIDs, passwords, and priorities stay
# aligned without gaps. Example .env:
#     WIFI_SSID=home_net,elixpo_srv,office
#     WIFI_PASSWORD=homepass,,officepass
#
# The singular WIFI_SSID / WIFI_PASSWORD constants below are the FIRST
# entry — kept for backward compatibility with any older code that read
# them directly. Boot-time wifi.py uses WIFI_NETWORKS and merges into
# /wifi.json on every boot.
_ssids     = _split_csv_keep(_env.get("WIFI_SSID",     ""))
_passwords = _split_csv_keep(_env.get("WIFI_PASSWORD", ""))

WIFI_NETWORKS = []
for _i, _ssid in enumerate(_ssids):
    if not _ssid:
        continue
    WIFI_NETWORKS.append({
        "ssid":     _ssid,
        "password": _passwords[_i] if _i < len(_passwords) else "",
        "priority": len(WIFI_NETWORKS) + 1,
        "metered":  False,
    })

WIFI_SSIDS     = [n["ssid"] for n in WIFI_NETWORKS]
WIFI_PASSWORDS = [n["password"] for n in WIFI_NETWORKS]
WIFI_SSID      = WIFI_SSIDS[0]     if WIFI_SSIDS     else ""
WIFI_PASSWORD  = WIFI_PASSWORDS[0] if WIFI_PASSWORDS else ""

OWM_API_KEY       = _env.get("OWM_API_KEY", "")
GH_TOKEN          = _env.get("GH_TOKEN", "")

WIFI_AUTO_CONNECT = True
WIFI_TX_DBM       = 11
WIFI_POWERSAVE    = True
BT_ADV_INTERVAL_MS = 500
APP_CATEGORIES = (
    ("Games",  "cat_games",  ("flappy", "snake", "racer", "pet", "patakha")),
    ("GitHub", "cat_github", ("badge", "commits")),
    ("Utils",  "cat_utils",  ("weather",)),
    ("Tools",  "cat_tools",  ("gallery", "transfer", "color_picker", "gamepad", "quest")),
    ("System", "cat_system", ("settings", "about")),
)
