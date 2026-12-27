#!/usr/bin/env bash
# Runs hosted `crumb exec` in throwaway Debian containers, the way
# chat.elixpo runs it in a sandbox (issue #580, section 2d of the handoff).
#
# For a normal user and for root, it:
#   1. starts a debian:stable-slim container and copies in a crumb binary;
#   2. makes a tiny git repository in /work;
#   3. starts a mock OpenAI-compatible endpoint inside the container that
#      asks for one shell command, then gives a final answer;
#   4. runs crumb exec --stream-json --input-format stream-json
#      --approvals always-ask --state-dir /state, answers the approval on
#      stdin, and checks the result;
#   5. checks that nothing in $HOME changed;
#   6. copies /work/.crumb and /state into a second, fresh container and
#      resumes the session there.
#
# If the container has no Landlock, the first run reports
# "policy": "shell_refused" and the script runs again with
# --allow-unconfined, so both outcomes are shown.
#
# Needs Docker, and downloads the image plus python3 and git inside it.
#
# Usage:
#   scripts/hosted-mode-container-test.sh <path to a Linux x86_64 crumb> [image]
#
# For example, after `cargo build --release -j 2 -p crumb-cli`:
#   scripts/hosted-mode-container-test.sh target/release/crumb

set -euo pipefail

if [[ $# -lt 1 || ! -f $1 ]]; then
    echo "usage: $0 <path to a Linux crumb binary> [image]" >&2
    exit 2
fi
crumb_bin=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
image=${2:-debian:stable-slim}
scratch=$(mktemp -d)
containers=()

cleanup() {
    for container in "${containers[@]}"; do
        docker rm -f "$container" >/dev/null 2>&1 || true
    done
    rm -rf "$scratch"
}
trap cleanup EXIT

# The mock endpoint: a tool call until the conversation has a tool result,
# then a final answer. Standard library only.
cat >"$scratch/mock.py" <<'PY'
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def sse(*chunks):
    lines = [f"data: {json.dumps(chunk)}\n\n" for chunk in chunks]
    return ("".join(lines) + "data: [DONE]\n\n").encode()


TOOL_CALL = sse(
    {"choices": [{"delta": {"tool_calls": [{
        "index": 0, "id": "call_1", "type": "function",
        "function": {"name": "run_shell",
                     "arguments": json.dumps({"command": "echo hosted-ok"})},
    }]}, "finish_reason": None}]},
    {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
)
ANSWER = sse(
    {"choices": [{"delta": {"content": "The command printed hosted-ok."},
                  "finish_reason": None}]},
    {"choices": [{"delta": {}, "finish_reason": "stop"}],
     "usage": {"prompt_tokens": 20, "completion_tokens": 6}},
)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        events = ANSWER if b'"role":"tool"' in body else TOOL_CALL
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(events)))
        self.end_headers()
        self.wfile.write(events)

    def log_message(self, *args):
        pass


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
PY

# Runs one turn, answers every approval with allow_once, checks the
# stream, and prints the session id. The transcript goes to argv[1].
cat >"$scratch/drive.py" <<'PY'
import json
import os
import subprocess
import sys

transcript_path, resume = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else None)
request = "Run echo hosted-ok and tell me what it printed."


def run(extra):
    command = ["crumb", "exec", "--stream-json", "--input-format", "stream-json",
               "--approvals", "always-ask", "--state-dir", "/state",
               "--model", "exec/mock", *extra]
    if resume:
        command += ["--resume", resume]
    command += ["--", request]
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": os.environ["HOME"],
        "CRUMB_EXEC_BASE_URL": "http://127.0.0.1:8765/v1",
        "CRUMB_EXEC_PROTOCOL": "openai_completions",
    }
    child = subprocess.Popen(command, cwd="/work", env=env, text=True,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    events = []
    for line in child.stdout:
        event = json.loads(line)
        events.append(event)
        if event["type"] == "approval_required":
            answer = {"type": "approval", "id": event["id"], "decision": "allow_once"}
            child.stdin.write(json.dumps(answer) + "\n")
            child.stdin.flush()
    child.stdin.close()
    return child.wait(timeout=300), events


def fail(message, events):
    print(f"FAIL: {message}", file=sys.stderr)
    for event in events:
        print(json.dumps(event), file=sys.stderr)
    sys.exit(1)


status, events = run([])
sandbox = next((e for e in events if e["type"] == "sandbox"), None)
print(f"sandbox event: {json.dumps(sandbox)}", file=sys.stderr)
if sandbox and sandbox.get("policy") == "shell_refused" and not resume:
    print("no OS sandbox here; running again with --allow-unconfined", file=sys.stderr)
    status, events = run(["--allow-unconfined"])

with open(transcript_path, "w") as transcript:
    for event in events:
        transcript.write(json.dumps(event) + "\n")

if status != 0:
    fail(f"crumb exited with {status}", events)
if not events or events[0]["type"] != "started":
    fail("the first line is not started", events)
if len(events) < 2 or events[1]["type"] != "sandbox":
    fail("the second line is not sandbox", events)
asked = [e for e in events if e["type"] == "approval_required"]
if not resume and len(asked) != 1:
    fail(f"expected one approval request, got {len(asked)}", events)
result = events[-1]
if result["type"] != "result" or result.get("outcome") != "completed":
    fail("the last line is not a completed result", events)
if resume and result.get("session_id") != resume:
    fail("the resumed turn has another session id", events)
print(result["session_id"])
PY

# start_container <name> <user|root>: a fresh container with python3, git,
# crumb and the two scripts, plus /work and /state for the test user.
start_container() {
    local name=$1 mode=$2
    containers+=("$name")
    docker run -d --name "$name" "$image" sleep infinity >/dev/null
    docker exec "$name" sh -c \
        'apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 git >/dev/null'
    docker cp "$crumb_bin" "$name:/usr/local/bin/crumb"
    docker cp "$scratch/mock.py" "$name:/opt/mock.py"
    docker cp "$scratch/drive.py" "$name:/opt/drive.py"
    docker exec "$name" sh -c 'chmod 755 /usr/local/bin/crumb && mkdir -p /work /state'
    if [[ $mode == user ]]; then
        docker exec "$name" sh -c 'useradd -m crumbtest && chown crumbtest: /work /state'
    fi
}

# user_flags <user|root>: docker exec flags for the test user.
user_flags() {
    if [[ $1 == user ]]; then
        echo "-u crumbtest -e HOME=/home/crumbtest -w /work"
    else
        echo "-u root -e HOME=/root -w /work"
    fi
}

# run_as <name> <user|root> <command...>: runs a command as the test user.
run_as() {
    local name=$1 mode=$2
    shift 2
    local flags
    read -r -a flags <<<"$(user_flags "$mode")"
    docker exec -i "${flags[@]}" "$name" "$@"
}

prepare_repo() {
    local name=$1 mode=$2
    run_as "$name" "$mode" sh -c 'git init -q . && git config user.email test@example.invalid \
        && git config user.name test && echo fixture > README.md && git add README.md \
        && git commit -qm init'
    local flags
    read -r -a flags <<<"$(user_flags "$mode")"
    docker exec -d "${flags[@]}" "$name" python3 /opt/mock.py 8765
    sleep 1
}

home_listing() {
    # $HOME expands inside the container.
    # shellcheck disable=SC2016
    run_as "$1" "$2" sh -c 'find "$HOME" -newer /opt/drive.py -print | sort'
}

run_case() {
    local mode=$1
    local first="crumb-hosted-$mode-1-$$" second="crumb-hosted-$mode-2-$$"
    echo "== $mode: first container"
    start_container "$first" "$mode"
    prepare_repo "$first" "$mode"
    local before session
    before=$(home_listing "$first" "$mode")
    session=$(run_as "$first" "$mode" python3 /opt/drive.py /tmp/transcript.jsonl)
    docker cp "$first:/tmp/transcript.jsonl" "$scratch/$mode-first.jsonl"
    if [[ $(home_listing "$first" "$mode") != "$before" ]]; then
        echo "FAIL: $mode: crumb wrote to \$HOME:" >&2
        home_listing "$first" "$mode" >&2
        exit 1
    fi
    echo "   session $session finished; \$HOME unchanged"

    echo "== $mode: second container, resuming from /work/.crumb and /state"
    mkdir -p "$scratch/$mode"
    docker cp "$first:/work/.crumb" "$scratch/$mode/crumb"
    docker cp "$first:/state" "$scratch/$mode/state"
    start_container "$second" "$mode"
    docker cp "$scratch/$mode/crumb" "$second:/work/.crumb"
    docker cp "$scratch/$mode/state/." "$second:/state"
    if [[ $mode == user ]]; then
        docker exec "$second" chown -R crumbtest: /work /state
    fi
    prepare_repo "$second" "$mode"
    local resumed
    resumed=$(run_as "$second" "$mode" python3 /opt/drive.py /tmp/transcript.jsonl "$session")
    docker cp "$second:/tmp/transcript.jsonl" "$scratch/$mode-second.jsonl"
    if [[ $resumed != "$session" ]]; then
        echo "FAIL: $mode: resumed session $resumed, expected $session" >&2
        exit 1
    fi
    echo "   resumed session $session in a fresh container"
    echo "   first run:"
    sed 's/^/     /' "$scratch/$mode-first.jsonl"
}

run_case user
run_case root
echo "PASS: hosted mode works as a normal user and as root in $image"
