# QFabric

**One program, two computing worlds, and a safer way to recover when timing
changes.**

[![PyPI](https://img.shields.io/pypi/v/qfabric?label=PyPI&color=3775A9)](https://pypi.org/project/qfabric/)
[![CI](https://github.com/elixpo/qfabric/actions/workflows/ci.yml/badge.svg)](https://github.com/elixpo/qfabric/actions/workflows/ci.yml)
[![arXiv](https://img.shields.io/badge/arXiv-2611.01598-b31b1b.svg)](https://arxiv.org/abs/2611.01598)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.23692354.svg)](https://doi.org/10.5281/zenodo.23692354)
[![License: Apache-2.0](https://img.shields.io/badge/software-Apache--2.0-blue.svg)](LICENSE)
[![Research](https://img.shields.io/badge/status-research-purple.svg)](paper/)

<p align="center">
  <img src="paper/figures/testbed.jpg"
       alt="QFabric running on an Arduino UNO Q connected to the test computer"
       width="760">
</p>

QFabric is a research system for computers that contain both a powerful Linux
processor and a small real-time processor. Instead of permanently deciding
which processor must run a function, a developer describes the timing behavior
the application needs. QFabric measures both sides, detects sustained timing
problems, and can move eligible work at a safe boundary. It then verifies the
new placement and either commits it or rolls back.

The first implementation runs on the **Arduino UNO Q**, combining Debian Linux
with an STM32 microcontroller running Zephyr RTOS.

## Why it exists

Linux is capable and flexible, but its timing can vary under load. A real-time
microcontroller is more predictable, but it has limited memory and compute
capacity. Traditional embedded applications choose between them during
development and keep that choice fixed.

QFabric asks a narrower research question:

> Can a lightweight runtime recover a violated empirical timing contract by
> safely changing where a portable function executes across a Linux–RTOS
> boundary?

Its answer is a measured recovery loop:

```text
observe → detect → check safety → switch → verify → commit or roll back
```

QFabric does not claim hard real-time certification or that adaptation always
beats expert tuning. It provides an evidence-driven fallback when an original
placement stops meeting its measured soft real-time contract.

## What the prototype demonstrates

- The same bounded task can execute on Linux or the real-time MCU.
- Decisions include communication cost, task semantics, and available MCU
  capacity—not execution speed alone.
- Switching waits for a zero-inflight epoch boundary.
- A probation window determines whether to commit or roll back.
- Every recommendation and recovery action has a replayable decision record.
- The onboard LED matrix exposes live runtime state without becoming part of
  the decision policy.

The Stage 12 evaluation measures five workloads in both domains under idle,
CPU-load, and higher-priority real-time contention. Every MCU call costs about
19 ms of dispatch, and because each call is issued and relayed by Linux
processes, Linux contention slows the MCU path more than the Linux path. Linux
met every contract, QFabric correctly never migrated, and a controller without
hysteresis would have made seven harmful moves, five of which probation rolled
back. Migration cannot isolate a task from Linux interference on this board;
the guards matter because they prevent harmful moves.

v1.1.0 supersedes the v1.0.x result of a 36.6% recovery improvement, which
came from timing a new Linux process per call and replaying MCU latencies from
idle traces. See [Stage 12 evaluation](docs/stage-12-evaluation.md).

## Try the command-line tools

QFabric supports Python 3.11 and newer:

```bash
python3 -m pip install qfabric
qf --help
```

The package provides analysis, profiling, contract, recommendation, recovery,
decision-history, visualization, instrumentation, and evaluation commands.
Hardware execution additionally requires an Arduino UNO Q flashed with the
matching firmware from this repository.

## Explore the research

| Start here | What it contains |
| --- | --- |
| [Research paper](https://arxiv.org/abs/2611.01598) | arXiv:2611.01598; LaTeX source, bibliography, and build instructions in [paper/](paper/) |
| [Stage 12 evaluation](docs/stage-12-evaluation.md) | Matched-load protocol, results, and the v1.0.x correction |
| [Stage 11 evaluation](docs/stage-11-evaluation.md) | Superseded evaluation, kept for transparency |
| [Recovery design](docs/stage-7-recovery.md) | Safe switching, probation, commit, and rollback |
| [Decision evidence](docs/stage-8-decisions.md) | Hash-chained records, explanations, and replay |
| [LED visualization](docs/stage-9-visualization.md) | Physical telemetry grammar and overhead evaluation |
| [Original research plan](https://github.com/elixpo/qfabric/issues/13) | The complete problem framing and staged build plan |

The repository includes raw and processed experimental evidence, independent
stage audits, reproducible paper tables and figures, package artifacts, and
checksum manifests.

## Build and verify

```bash
python3 -m unittest discover -s tests -v
python3 -m compileall -q src tests
make -C paper
```

Hardware-independent checks use the Python standard library. Hardware campaigns
and firmware builds require the UNO Q toolchain described in
[the Stage 1 guide](docs/stage-1.md).

## Authors and citation

QFabric is authored by:

- **Ayushman Bhattacharya** — [ayushman.elixpo@gmail.com](mailto:ayushman.elixpo@gmail.com)
- **Anwesha Chakraborty** — [anwesha.elixpo@gmail.com](mailto:anwesha.elixpo@gmail.com)

Use [CITATION.cff](CITATION.cff) when citing the software or research artifact.
Versioned releases contain the paper, audited evaluation, package distributions,
manifest, and SHA-256 checksums.

## Licensing

The QFabric software and non-manuscript project material are licensed under the
[Apache License 2.0](LICENSE).

The manuscript, its original figures and tables, and the testbed photograph are
© 2026 Ayushman Bhattacharya and Anwesha Chakraborty and licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); see
[paper/LICENSE.md](paper/LICENSE.md). Reuse is permitted with attribution.

## Project home

- Repository: <https://github.com/elixpo/qfabric>
- Issues: <https://github.com/elixpo/qfabric/issues>
- Python package: <https://pypi.org/project/qfabric/>

