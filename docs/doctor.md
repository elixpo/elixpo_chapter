# Doctor squad

`agents.doctor` reads the RTK token ledger and looks for runaway spend and
loops. It reports at most one GitHub incident at a time and never becomes a
source of runaway cost itself:

- diagnosis is deterministic and makes no model call;
- the only model call is a `qwen-safety` check on an incident body, made only
  when an incident is about to be posted, under a 400-token ceiling and a
  one-call circuit breaker;
- it never changes another squad's state, re-runs a squad, retries itself or
  raises a budget.

The workflow `.github/workflows/doctor.yml` runs daily and on demand. Manual
runs default to a dry run. It has `contents: read` and `issues: write`, a
5-minute job timeout, and a 120-second reporting timeout. `state/doctor.json`
is uploaded as the `doctor` run artifact, because `main` only accepts pull
requests.

## Telemetry

The ledger, `state/token_log.jsonl`, has one row per model call. `rtk.Router`
now adds three fields to each row:

- `fingerprint`: a 16-character digest of role, model, messages, tool schemas,
  effort and `max_tokens`. Prompts are never stored.
- `run_id`: from `GITHUB_RUN_ID`, when set.
- `invalid_output: true`: when the caller's `validate` hook rejected the
  response.

Cache hits are zero-usage rows marked `"cache": "hit"`. Rows without a
timestamp can't be placed in a window and are ignored.

When there is no ledger, or its newest row is older than `stale_after_hours`,
health is **`unknown`**. Missing telemetry is never reported as healthy.

## Detectors

All thresholds are set in `config/doctor.yaml`. A threshold of 0 turns that
detector off.

| Kind | Fires when |
| --- | --- |
| `call_spike` | one call exceeds `call_tokens` |
| `role_spike`, `task_spike`, `run_spike` | a role, squad (`task_id`) or run exceeds its token limit within the window |
| `retry_storm` | one run makes more than `run_calls` calls |
| `retry_loop` | one request fingerprint repeats `retry_loop` times within a run |
| `repeated_request` | one fingerprint repeats `repeated_requests` times across the window (no-progress cycle) |
| `invalid_outputs` | `invalid_outputs` or more responses fail validation |
| `routing_violation` | a call used a model that `config/models.yaml` doesn't assign to its role |
| `low_cache_hit_rate` | the hit rate for cacheable roles drops below `min_cache_hit_rate`, once there are at least `min_cacheable_calls` calls |

## Circuit breaker

`rtk.breaker.CircuitBreaker` runs inside every `Router` built by
`Router.from_settings`. It stops model calls in a run once any limit in the
`circuit_breaker` section is reached:

- tokens spent;
- number of calls;
- the same request sent `max_repeats` times.

It raises `CircuitOpen`, a subclass of `BudgetExceeded`, so squads stop instead
of retrying. Cache hits don't count against it.

## Incidents

An anomalous report opens a single issue labelled `doctor-incident` and marked
`<!-- elixpoo:doctor-incident -->`. Later reports add comments to that issue.

Each report carries a stable fingerprint built from its anomaly kinds and
subjects. If the same fingerprint was reported within `cooldown_hours`, nothing
is posted. Each report links the responsible run and gives the exact role,
squad, model and token counts.

Reporting is attempted once per run. If the safety check or GitHub fails, the
failure is recorded under `reporting` in `state/doctor.json` and the run exits
1. The next scheduled run is the only retry.

## Local dry run

```bash
python -m agents.doctor --dry-run                           # state/token_log.jsonl
python -m agents.doctor --dry-run --ledger path/to/ledger.jsonl
```

A dry run prints the report. For an anomaly, it also renders a preview of the
incident body. It never posts. Healthy and unknown runs need no keys. An
anomalous dry run needs `GITHUB_TOKEN` to read the existing incident, and
`ELIXPO_POLLINATIONS_API_KEY` for the safety check. The run writes
`state/doctor.json` and `state/contracts.json`; restore them with
`git checkout -- state/` if you don't mean to commit them.

## Incident recovery

1. Open the linked run and match the evidence to the role and squad named in
   the incident.
2. Fix the cause: the prompt or evidence size, a retry path, the role's model
   in `config/models.yaml`, or a budget or threshold that is wrong for real
   traffic. Change thresholds in `config/doctor.yaml`, not in squad code.
3. Close the incident issue. The next anomaly opens a new one. Leaving it open
   keeps later reports in the same thread.
4. If the circuit breaker stopped a legitimate run, raise the matching
   `circuit_breaker` limit in `config/doctor.yaml` through a pull request. The
   Doctor never raises limits itself.
