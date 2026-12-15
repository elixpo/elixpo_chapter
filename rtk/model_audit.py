"""Fail when a model in config/models.yaml is missing or paid-only on Pollinations.

Paid-only models draw on paid pollen and return 402 once it runs out, so a model
that Pollinations moves to paid-only silently starts spending money and later
breaks every squad. Run it with `python -m rtk.model_audit`; the scheduled
security-gates workflow does.
"""

from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path
from typing import Any

from rtk.router import load_models_config

MODELS_URL = "https://gen.pollinations.ai/text/models"
ROOT = Path(__file__).resolve().parents[1]


def configured_models(config: dict[str, Any]) -> dict[str, str]:
    """Role -> model name for every role in models.yaml."""
    return {role: str(spec["model"]) for role, spec in (config.get("roles") or {}).items()}


def problems(configured: dict[str, str], catalog: list[dict[str, Any]]) -> list[str]:
    """Each configured model must exist and be free-tier. Aliases resolve like the API does."""
    by_name: dict[str, dict[str, Any]] = {}
    for model in catalog:
        for name in (model.get("name"), *(model.get("aliases") or [])):
            if name:
                by_name[str(name)] = model
    found = []
    for role, name in sorted(configured.items()):
        model = by_name.get(name)
        if model is None:
            found.append(f"{role}: {name} is not in the Pollinations catalog")
        elif model.get("paid_only"):
            found.append(f"{role}: {name} ({model.get('name')}) is paid-only")
    return found


def _catalog() -> list[dict[str, Any]]:
    request = urllib.request.Request(MODELS_URL, headers={"user-agent": "elixpoo-model-audit"})
    with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310 (fixed https URL)
        data = json.load(response)
    return data if isinstance(data, list) else list(data.get("data") or data.get("models") or [])


def main() -> None:
    configured = configured_models(load_models_config(ROOT / "config/models.yaml"))
    found = problems(configured, _catalog())
    for line in found:
        print(f"::error::{line}")
    if found:
        print("Pick a free-tier model (paid_only: false) for each role in config/models.yaml.")
        sys.exit(1)
    print(f"All {len(configured)} configured models are free-tier.")


if __name__ == "__main__":
    main()
