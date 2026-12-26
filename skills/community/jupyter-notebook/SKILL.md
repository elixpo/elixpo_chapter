---
name: jupyter-notebook
description: "Use when the user asks to create, scaffold, or edit Jupyter notebooks (.ipynb) for experiments, explorations, or tutorials. Gives a clean notebook skeleton, structure patterns and a quality checklist."
license: Apache-2.0
---

# Jupyter Notebook Skill

> Imported into Crumb from [openai/skills](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/jupyter-notebook) (`skills/.curated/jupyter-notebook`, commit `49f948faa9258a0c61caceaf225e179651397431`).
> Original work by OpenAI (the upstream LICENSE.txt carries no separate copyright line). Licensed under Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0); the full text is in `LICENSE` next to this file.
> Modified for Crumb: see "Changes for Crumb" at the end.

Create clean, reproducible Jupyter notebooks for two primary modes:

- Experiments and exploratory analysis
- Tutorials and teaching-oriented walkthroughs

Start from the notebook skeleton below for consistent structure and fewer JSON mistakes.

## When to use
- Create a new `.ipynb` notebook from scratch.
- Convert rough notes or scripts into a structured notebook.
- Refactor an existing notebook to be more reproducible and skimmable.
- Build experiments or tutorials that will be read or re-run by other people.

## Decision tree
- If the request is exploratory, analytical, or hypothesis-driven, choose `experiment`.
- If the request is instructional, step-by-step, or audience-specific, choose `tutorial`.
- If editing an existing notebook, treat it as a refactor: preserve intent and improve structure.

## Workflow
1. Lock the intent.
Identify the notebook kind: `experiment` or `tutorial`.
Capture the objective, audience, and what "done" looks like.

2. Scaffold from the skeleton.
Write the file with `write_file`, starting from the "Notebook skeleton" section below. Put new notebooks where the user asks, or next to the code they describe.

3. Fill the notebook with small, runnable steps.
Keep each code cell focused on one step.
Add short markdown cells that explain the purpose and expected result.
Avoid large, noisy outputs when a short summary works.

4. Apply the right pattern.
For experiments, follow "Reference: experiment patterns" below.
For tutorials, follow "Reference: tutorial patterns" below.

5. Edit safely when working with existing notebooks.
Preserve the notebook structure; avoid reordering cells unless it improves the top-to-bottom story.
Prefer targeted edits over full rewrites.
If you must edit raw JSON, review "Reference: notebook structure" below first.

6. Validate the result.
Run the notebook top-to-bottom when the environment allows.
If execution is not possible, say so explicitly and call out how to validate locally.
Use the final pass checklist in "Reference: quality checklist" below.

## Notebook skeleton

Added for Crumb, replacing the upstream templates and helper script. Write it with `write_file`, then fill in the cells:

```json
{
  "cells": [
    {"cell_type": "markdown", "id": "title", "metadata": {}, "source": ["# <Title>\n", "\n", "<Objective and what done looks like.>"]},
    {"cell_type": "code", "id": "setup", "execution_count": null, "metadata": {}, "outputs": [], "source": ["# Imports and configuration\n"]}
  ],
  "metadata": {
    "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
    "language_info": {"name": "python"}
  },
  "nbformat": 4,
  "nbformat_minor": 5
}
```

Every cell needs a unique `id` in nbformat 4.5.

## Temp and output conventions
- Keep intermediate files in a temporary folder and delete them when done.
- Use stable, descriptive filenames (for example, `ablation-temperature.ipynb`).

## Dependencies (install only when needed)
Running a notebook needs Jupyter. If it is missing, suggest the install command for the project's tool (for example `uv pip install jupyterlab ipykernel`) and ask the user before running it, because it downloads packages.

## Environment
No required environment variables.

## Reference: experiment patterns

_From upstream `references/experiment-patterns.md`._

### Experiment Patterns

Use this structure for exploratory and experimental work:

- Title and objective: state the question and the success criteria.
- Setup and reproducibility: import only what you need, set a seed early, and keep configuration in one short cell.
- Plan: list hypotheses, sweeps, and metrics before running code.
- Minimal baseline: start with the smallest runnable example and confirm it runs end-to-end before adding complexity.
- Results and notes: summarize findings in markdown near the relevant code and record key metrics in a small dictionary or table-like structure.
- Next steps: decide whether to continue, pivot, or stop, and capture follow-up ideas as short bullets.

## Reference: tutorial patterns

_From upstream `references/tutorial-patterns.md`._

### Tutorial Patterns

Use this structure for teaching and walkthroughs:

- Audience, prerequisites, and learning goals: say who it is for, list what they should already know, and state what they will be able to do by the end.
- Outline: provide a short numbered outline so readers can skim.
- Step-by-step flow: pair a short markdown explanation with a small code cell that runs on its own and a brief interpretation of the result.
- Exercises: include at least one exercise that reinforces the key concept and provide an answer scaffold in the next cell.
- Pitfalls and extensions: call out one common mistake and how to fix it, and suggest one optional extension for curious readers.

## Reference: notebook structure

_From upstream `references/notebook-structure.md`._

### Notebook Structure

Jupyter notebooks are JSON documents with this high-level shape:

- `nbformat` and `nbformat_minor`
- `metadata`
- `cells` (a list of markdown and code cells)

When editing `.ipynb` files programmatically:

- Preserve `nbformat` and `nbformat_minor` from the template.
- Keep `cells` as an ordered list; do not reorder unless intentional.
- For code cells, set `execution_count` to `null` when unknown.
- For code cells, set `outputs` to an empty list when scaffolding.
- For markdown cells, keep `cell_type="markdown"` and `metadata={}`.

Prefer starting from the notebook skeleton in this skill over hand-authoring raw notebook JSON from scratch.

## Reference: quality checklist

_From upstream `references/quality-checklist.md`._

### Quality Checklist

Before delivering a notebook:

- Run it top-to-bottom at least once (or as much as the environment allows).
- Ensure early cells set all required state; avoid hidden state from prior runs.
- Keep outputs tidy. Avoid giant outputs when a short summary works.
- Prefer small tables, key metrics, or short printouts.
- Keep the narrative skimmable. Use headings and short bullets, and avoid long paragraphs.
- Leave helpful TODOs only when necessary, and label them clearly.
- If execution is not possible, call out the risk and how to validate locally.

## Changes for Crumb

This file was modified from the upstream version on 2026-12-23:

- Rewrote the front matter to Crumb's skill format and dropped the Codex-specific quoting.
- Removed the `$CODEX_HOME` skill path, the bundled `scripts/new_notebook.py` helper and the `assets/` templates; added a small notebook skeleton written with `write_file` instead.
- Removed the upstream repository's `output/jupyter-notebook/` convention.
- Package installs now need the user's approval.
- Inlined the four `references/` files as sections at the end, because Crumb loads only `SKILL.md`.
