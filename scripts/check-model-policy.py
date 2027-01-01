#!/usr/bin/env python3
"""Fails when a first-choice model has left the Pollinations catalogue."""

import json
import sys
import urllib.request
from pathlib import Path

POLICY = Path(__file__).resolve().parent.parent / "crates/crumb-cli/assets/model-policy.json"
CATALOGUE = "https://gen.pollinations.ai/v1/models"


def first_choices(policy: dict) -> set[str]:
    packs = {
        pack[role]
        for pack in policy["packs"]
        for role in ("router", "coder", "vision", "image_generation")
    }
    return packs | {models[0] for models in policy["routes"].values()} | {policy["text_to_speech"]}


def missing(policy: dict, catalogue: dict) -> list[str]:
    known = {
        name
        for model in catalogue["data"]
        for name in (model["id"], *(model.get("aliases") or []))
    }
    return sorted(first_choices(policy) - known)


def main() -> int:
    request = urllib.request.Request(CATALOGUE, headers={"User-Agent": "crumb-model-policy"})
    with urllib.request.urlopen(request, timeout=30) as response:
        catalogue = json.load(response)
    gone = missing(json.loads(POLICY.read_text()), catalogue)
    for model in gone:
        print(f"not in the catalogue: {model}", file=sys.stderr)
    return 1 if gone else 0


if __name__ == "__main__":
    sys.exit(main())
