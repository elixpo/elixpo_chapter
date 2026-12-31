# App Store catalogue and app manifests

The App Store downloads [`apps_market/index.json`](../apps_market/index.json)
to browse apps, then installs the selected app's files into `/apps/<id>/`.
Each app also has a `manifest.json` in its source folder, which is installed
with the app. The two files serve different purposes: the catalogue
describes what is available remotely; the manifest describes the app itself.

## The app manifest

Put this JSON object in `apps_market/<folder>/manifest.json`. Use strings
for the metadata fields.

| Field | Required? | Meaning and reader |
| --- | --- | --- |
| `name` | Yes | Human-readable app name. Seeds the catalogue name for a new entry; displayed by the [launcher](../oreoOS/launcher.py) for installed apps. |
| `version` | Yes | Dot-separated numeric version string (e.g. `"0.1.0"`). Copied to the catalogue by the [index builder](../tools/build_store_index.py); [Store version checks](../oreoOS/store.py) compare numeric components to the installed version. Bump it for an update. |
| `type` | No; defaults to `"app"` | If present, must be `"app"`. Checked by the [validator](../tools/validate_app.py) and [installer](../oreoOS/store.py). The [launcher](../oreoOS/launcher.py) also reads it. |
| `slug` | No; defaults to folder name | Stable app ID and installed package directory. Read by [app_id](../tools/validate_app.py) and [build](../tools/build_store_index.py). Use 1–32 lowercase ASCII letters, digits or underscores, starting with a letter; supply a slug when the source folder's name does not conform. Do not reuse a built-in or another Store app's ID. |
| `description` | Recommended | Brief description (keep it under 120 characters). Seeds the catalogue description and initial tagline for new entries; read by the [validator](../tools/validate_app.py) and [Store's installed-app view](../apps/store/src/app.py). |
| `author` | Recommended | Contributor or project name. Seeds the catalogue author; shown on the [launcher](../oreoOS/launcher.py)'s opening panel and in the Store. |
| `icon` | Recommended | PNG filename, e.g. `"my_app_icon.png"`. [app_icon.py](../tools/app_icon.py) uses its stem (hyphens converted to underscores) to create `assets/optimized/<stem>.py`. The builder copies an explicitly supplied icon to the catalogue; the [launcher](../oreoOS/launcher.py) reads it locally. |
| `color` | Optional, not needed for Store apps | The [launcher](../oreoOS/launcher.py) reads this legacy display metadata, defaulting to `None`; the catalogue builder does not copy it. |

The [validator](../tools/validate_app.py) requires nonempty name and version
fields and checks the ID, type and folder structure. The manifest does
not need `id`, `path`, `tagline`, `category`, `size` or `files`: these
belong to the catalogue. The [template](../app_templates/manifest.json)
and [app-writing guide](APPS.md) are good starting points.

## The catalogue

The top-level object, produced by
[`build_store_index.py`](../tools/build_store_index.py), has three fields:

| Field | JSON type | Producer and reader |
| --- | --- | --- |
| `format` | Integer | Builder emits `1`. Keep that value; [parse_index](../oreoOS/store.py) currently checks the object and its apps array rather than branching on the format number. |
| `featured` | Array of strings | Maintainers curate the app IDs in display order. The builder preserves the array (default `[]`); the [Store](../oreoOS/store.py) keeps only IDs present in the catalogue, and the [Discover view](../apps/store/src/app.py) cycles through them. |
| `apps` | Array of objects | One entry per app. The builder preserves existing entries' order by path, appending new paths in sorted order; [parse_index](../oreoOS/store.py) skips invalid entries and duplicate IDs (first valid entry wins). |

### Entry fields

Edit the five curated fields by hand. The builder seeds their values only
for new paths, and preserves them on later runs. The remaining fields
come from the source folder and should be regenerated rather than edited.

| Field | JSON type | Source | Reader / purpose |
| --- | --- | --- | --- |
| `id` | String | Computed: manifest slug or folder name. | [Store](../oreoOS/store.py): identifies installed app under `/apps/<id>/` and matches featured IDs. |
| `path` | String | Computed: `apps_market/<folder>`, preserving case. | [Store](../oreoOS/store.py): source path for file and icon downloads. Not necessarily the same as the ID. |
| `name` | String | Curated; initially manifest name or folder name. | [Store renderer](../apps/store/src/render.py): display title. |
| `tagline` | String | Curated; initially first 28 characters of manifest description. Shorten to **24 characters or fewer**. | [Discover view](../apps/store/src/app.py): one-line subtitle; [catalogue test](../tests/test_store.py) checks the 24-character limit. |
| `description` | String | Curated; initially manifest description or empty string. | [Store renderer](../apps/store/src/render.py): details screen. |
| `category` | String | Curated; initially `"Tools"`. Choose Games, Tools, Utilities, Social or System. | [Store renderer](../apps/store/src/render.py): category label and colours; [catalogue test](../tests/test_store.py) checks allowed categories. |
| `author` | String | Curated; initially manifest author or empty string. | [Store renderer](../apps/store/src/render.py): details screen credit. |
| `version` | String | Computed: manifest version converted to string (builder fallback `"0"`). | [Store](../oreoOS/store.py): determines INSTALL, OPEN or UPDATE by comparing with installed manifest. |
| `icon` | String | Copied from manifest if nonempty; an existing catalogue icon is otherwise retained. | [Store](../oreoOS/store.py): resolves the OS-shipped, cached or installed optimized icon, or fetches it from the app's `assets/optimized/` directory. |
| `size` | Integer | Computed: sum of listed file sizes in bytes. | [Store](../oreoOS/store.py) and [Discover view](../apps/store/src/app.py): size display; installation checks free space using the sum of actual listed file sizes. |
| `files` | Array of two-element arrays | Computed: sorted `[relative_path, byte_count]` pairs for device files. | [Installer](../oreoOS/store.py): determines which files to download, verifies their lengths and stages the complete app before replacing the installed copy. |

Keep all metadata populated: [tests/test_store.py](../tests/test_store.py)
checks that the seven displayed text fields are nonempty, categories are
valid, and taglines fit. The runtime reader tolerates some missing
metadata (for instance, it falls back to the ID for the name), but that
is not a reason to omit it for a new entry.

The curated fields are independent of the installed manifest after the
first generation. If you update a manifest's name, description or author,
also adjust the matching catalogue entry if its displayed metadata should
change.

### File list rules

Both [the builder](../tools/build_store_index.py) and
[the badge reader](../oreoOS/store.py) use the same `device_file` rule:

- Include root `__init__.py`, `main.py`, `manifest.json` and
  `assets/__init__.py` when present.
- Include Python source or compiled `.mpy` files anywhere under `src/`.
- Include direct `.py` files under `assets/optimized/` (not nested files).
- Exclude `tests/`, `__pycache__/`, raw images, documentation and
  other host-only files.

Use forward slashes, paths relative to the app folder (not to the repo),
and actual byte lengths, not character counts. The reader rejects
absolute paths, backslashes, empty path components, `.` and `..`, and
paths longer than 96 characters. Include at least `main.py` and
`manifest.json` or installation fails; an importable app also needs
`__init__.py`. Ensure the byte count matches the file at the indexed
revision, including any newline at the end of a text file.

If an app is announced before its source folder exists, the builder
retains its existing known catalogue fields. A missing or empty file
list is supported as a fallback: the Store asks the GitHub API for the
device files at install time. Once the folder lands, regenerate the
catalogue and commit the explicit file list and size.

## Worked example

Here is the [Gestures manifest](../apps_market/gestures/manifest.json),
formatted for readability:

```json
{
  "name": "Gestures",
  "description": "Configure shake, flip, and tap quick-actions.",
  "type": "app",
  "version": "0.1",
  "icon": "settings_icon.png",
  "author": "Circuit-Overtime"
}
```

The folder name is already a valid ID, so no slug is needed. An example
catalogue containing just this app is shown below. The file sizes come
from its existing catalogue entry, not from the reformatted manifest
above. The icon is supplied by the OS image.

```json
{
  "format": 1,
  "featured": ["gestures"],
  "apps": [
    {
      "id": "gestures",
      "path": "apps_market/gestures",
      "name": "Gestures",
      "tagline": "Shake, flip, tap actions",
      "description": "Choose what shaking, flipping and tapping the badge does.",
      "category": "System",
      "author": "Circuit-Overtime",
      "version": "0.1",
      "icon": "settings_icon.png",
      "size": 8149,
      "files": [
        ["__init__.py", 0],
        ["main.py", 244],
        ["manifest.json", 176],
        ["src/__init__.py", 0],
        ["src/app.py", 7729]
      ]
    }
  ]
}
```

To add your own entry by hand, use your own folder, ID and manifest
metadata, pick a category and short tagline, list the actual device files,
and add their byte counts for `size`. Append the object to the existing
`apps` array; do not replace the catalogue with the example. Only add
its ID to `featured` if the maintainers choose to feature it.

## Check before opening a pull request

From the repository root, after writing your new app or editing the
metadata:

```bash
python3 tools/validate_app.py apps_market/my_app
python3 tools/build_store_index.py
# Edit the curated fields in apps_market/index.json as needed.
python3 tools/build_store_index.py --check
python3 -m unittest discover -s tests -p test_store.py
```

The builder and catalogue tests catch stale generated entries. Review
the diff and commit your app folder and catalogue together. See
[apps_market/README.md](../apps_market/README.md) for the Store workflow.
