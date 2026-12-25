from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
CALLERS = (
    "elixpoo-triage.yml",
    "elixpoo-mentions.yml",
    "elixpoo-merge-memory.yml",
)
REUSABLES = (
    "elixpoo-triage-reusable.yml",
    "elixpoo-mention-reusable.yml",
    "elixpoo-review-reusable.yml",
    "elixpoo-merge-memory-reusable.yml",
)


def test_callers_are_pinned_minimal_and_never_use_pull_request_target() -> None:
    for name in CALLERS:
        text = (ROOT / "distribution/workflows" / name).read_text()
        assert "uses: elixpo/agent.elixpo/.github/workflows/" in text
        assert "@v2" in text
        assert "permissions: {}" in text
        assert "pull_request_target" not in text
        assert "actions/checkout" not in text


def test_reusable_workflows_use_workflow_call_and_bounded_permissions() -> None:
    for name in REUSABLES:
        text = (ROOT / ".github/workflows" / name).read_text()
        assert "workflow_call:" in text
        assert "pull_request_target" not in text
        assert "contents: write" not in text


def test_no_active_legacy_workflow_executes_coding_squads() -> None:
    forbidden = (
        "python -m agents.solve",
        "python -m agents.submit",
        "python -m agents.vet",
        "python -m agents.pick",
        "python -m agents.admission",
        "python -m agents.steward.fix",
    )
    for path in (ROOT / ".github/workflows").glob("*.yml"):
        text = path.read_text()
        assert not any(command in text for command in forbidden), path


def test_workflow_yaml_is_parseable() -> None:
    for folder in (ROOT / ".github/workflows", ROOT / "distribution/workflows"):
        for path in folder.glob("*.yml"):
            assert isinstance(yaml.safe_load(path.read_text()), dict), path


def _declared_secrets(name: str) -> dict:
    workflow = yaml.safe_load((ROOT / ".github/workflows" / name).read_text())
    # PyYAML reads the bare `on:` key as boolean True.
    return workflow[True]["workflow_call"].get("secrets") or {}


def test_reusable_workflow_secrets_avoid_reserved_names() -> None:
    # GitHub refuses to start a caller whose called workflow declares a
    # `workflow_call` secret named github_token (it collides with the built-in
    # GITHUB_TOKEN) or starting with GITHUB_; every Elixpoo run then fails
    # before its first job.
    for name in REUSABLES:
        workflow = yaml.safe_load((ROOT / ".github/workflows" / name).read_text())
        triggers = workflow.get(True) or workflow.get("on") or {}
        secrets = (triggers.get("workflow_call") or {}).get("secrets") or {}
        assert secrets, f"{name} declares no workflow_call secrets"
        for secret in secrets:
            assert not str(secret).upper().startswith("GITHUB_"), f"{name}: secret {secret} is reserved"


def test_callers_pass_exactly_the_secrets_their_reusable_declares() -> None:
    for folder in (ROOT / ".github/workflows", ROOT / "distribution/workflows"):
        for name in CALLERS:
            workflow = yaml.safe_load((folder / name).read_text())
            for job in workflow["jobs"].values():
                target = job["uses"].split("/")[-1].split("@")[0]
                declared = _declared_secrets(target)
                passed = set(job.get("secrets") or {})
                required = {key for key, spec in declared.items() if (spec or {}).get("required")}
                assert passed <= set(declared), (folder.name, name, passed - set(declared))
                assert required <= passed, (folder.name, name, required - passed)


def test_merge_memory_accepts_the_gist_id_input_and_legacy_secret() -> None:
    for folder in (ROOT / ".github/workflows", ROOT / "distribution/workflows"):
        caller = yaml.safe_load((folder / "elixpoo-merge-memory.yml").read_text())
        job = caller["jobs"]["remember"]
        assert job["with"]["gist_id"] == "${{ vars.ELIXPOO_FOLLOWUP_GIST_ID }}", folder
        assert "gist_id" not in (job.get("secrets") or {}), folder

    reusable = yaml.safe_load((ROOT / ".github/workflows/elixpoo-merge-memory-reusable.yml").read_text())
    call = reusable[True]["workflow_call"]
    assert call["inputs"]["gist_id"]["type"] == "string"
    assert call["inputs"]["gist_id"]["required"] is False
    assert call["secrets"]["gist_id"]["required"] is False
    step = next(
        step for step in reusable["jobs"]["remember"]["steps"]
        if step.get("run") == "python -m agents.elixpoo_v2 merge-memory"
    )
    assert step["env"]["ELIXPOO_FOLLOWUP_GIST_ID"] == "${{ inputs.gist_id || secrets.gist_id }}"


CACHED = ("elixpoo-triage-reusable.yml", "elixpoo-mention-reusable.yml")


def test_shared_cache_is_optional_and_never_reaches_private_repositories() -> None:
    for name in CACHED:
        assert _declared_secrets(name)["gist_token"] == {"required": False}, name
        text = (ROOT / ".github/workflows" / name).read_text()
        # Fails closed: a missing `private` field must not count as public.
        assert (
            "ELIXPOO_CACHE_GIST_ID: ${{ github.event.repository.private == false "
            "&& vars.ELIXPOO_CACHE_GIST_ID || '' }}"
        ) in text, name
        assert "ELIXPOO_GIST_AGENTIC_TOKEN: ${{ secrets.gist_token }}" in text, name


def test_review_reusable_is_retired_and_never_runs() -> None:
    text = (ROOT / ".github/workflows/elixpoo-review-reusable.yml").read_text()
    assert "if: ${{ false }}" in text
    assert "python -m agents" not in text
    assert not (ROOT / "distribution/workflows/elixpoo-review.yml").exists()
    assert not (ROOT / ".github/workflows/elixpoo-review.yml").exists()
