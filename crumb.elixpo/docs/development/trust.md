# Trust guarantees

What Crumb promises, and the test that proves each part. A part with no test is
listed as a gap; do not describe it as verified. Part of #692.

A change that removes or weakens a test listed here needs the same care as a
change to the guarantee itself.

## Models cannot grant themselves permissions

| Proven | Test |
|---|---|
| A setting changed in `.crumb/` during a turn is held until the user applies it | `a_change_during_a_turn_is_held_until_the_user_applies_it` (`crumb-cli/src/config_guard.rs`) |
| Without a terminal, a held change is never applied | `without_a_terminal_a_change_is_never_applied` (same file) |
| A script changed during a turn does not run unconfirmed | `a_script_changed_during_a_turn_is_refused_until_the_user_confirms_it` (same file) |
| Unanswered and cancelled approvals deny | `unanswered_or_cancelled_approvals_deny` (`crumb-cli/src/acp.rs`), `an_unanswered_approval_is_denied_at_the_timeout` (`crumb-cli/src/exec_hosted_tests.rs`) |
| Plan mode denies writes and execution | `plan_mode_denies_writes_and_execution_but_allows_reading` (`crumb-agent/src/permission_mode.rs`) |

Gap: no test drives a model turn that tries to change the approval mode or a
saved permission choice. Today no tool offers either.

## Secrets are not saved to memory or logs

| Proven | Test |
|---|---|
| Memory refuses a secret instead of masking it | `secrets_are_refused_not_masked` (`crumb-memory/src/store/tests.rs`) |
| Memory exports contain no secrets | `secrets_are_never_exported` (`crumb-memory/src/store/export_tests.rs`) |
| Saved conversations redact secrets | `conversations_round_trip_with_secrets_redacted_and_private` (`crumb-cli/src/session_resume.rs`) |
| Command history skips commands that carry secrets | `sensitive_detection_skips_secrets_and_records_ordinary_commands` (`crumb-history/src/lib.rs`) |
| Full-access agent commands do not receive credential variables | `full_access_commands_never_receive_token_variables` (`crumb-tools/src/shell.rs`) |

Detection is by known shapes and names. A secret that looks like ordinary text
is not recognised.

## The terminal keeps working when AI fails

| Proven | Test |
|---|---|
| A resolved command is routed to the shell, not to a model | `resolved_commands_always_remain_native` (`crumb-agent/src/routing.rs`) |

Gap: no test starts Crumb with no key or an unreachable provider and checks
that shell commands still run.

## Startup does not wait on the network

Gap: no test. This is not verified.
