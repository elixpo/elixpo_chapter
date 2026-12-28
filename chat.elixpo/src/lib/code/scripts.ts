import { quote } from "@/lib/sandbox/client";

/**
 * What runs inside a code session's sandbox. The project is in ~/repo and our
 * own files are in ~/.elixpo, so they never show up as changes.
 */

export const UPLOAD = ".elixpo/upload";
const CRUMB = {
  url: "https://github.com/elixpo/crumb.elixpo/releases/download/v1.9.0/crumb-linux-x86_64.tar.gz",
  sha256: "8bffa127b8b6691911d8b45868b5bbbca5611077feb121a24eac125304ead062",
};

/** Turns a folder of files into a repository whose first commit is the starting point. */
const FIRST_COMMIT = `
cd "$HOME/repo"
[ -d .git ] || git init -q -b main
git config user.name >/dev/null || git config user.name Crumb
git config user.email >/dev/null || git config user.email noreply@elixpo.com
mkdir -p .git/info && echo .crumb/ >> .git/info/exclude
if ! git rev-parse -q --verify HEAD >/dev/null; then
  git add -A >/dev/null 2>&1
  git -c commit.gpgsign=false commit -q --allow-empty --no-verify -m "Starting point"
fi
git rev-parse HEAD
git rev-parse --abbrev-ref HEAD`;

/** Each prints the starting commit and the branch on its last two lines. */
export const setup = {
  clone: (repo: string, branch: string | null) => `set -e
rm -rf "$HOME/repo"
GIT_TERMINAL_PROMPT=0 git clone -q --depth 50 ${branch ? `--branch ${quote(branch)}` : ""} -- ${quote(`https://github.com/${repo}.git`)} "$HOME/repo" >&2
${FIRST_COMMIT}`,
  empty: `set -e
rm -rf "$HOME/repo" && mkdir "$HOME/repo"
${FIRST_COMMIT}`,
  tarball: `set -e
rm -rf "$HOME/repo" && mkdir "$HOME/repo"
tar xzf "$HOME/${UPLOAD}" -C "$HOME/repo" --strip-components=1 --no-same-owner
rm -f "$HOME/${UPLOAD}"
${FIRST_COMMIT}`,
  /** One folder around everything is left out. Exits with 9 when the archive is too big or broken. */
  zip: `set -e
rm -rf "$HOME/repo" && mkdir "$HOME/repo"
python3 - <<'END' || exit 9
import os, sys, zipfile
home = os.path.expanduser("~")
with zipfile.ZipFile(home + "/${UPLOAD}") as archive:
    items = [i for i in archive.infolist() if not i.filename.startswith("__MACOSX/") and not i.is_dir()]
    if not items or len(items) > 20000 or sum(i.file_size for i in items) > 300_000_000:
        sys.exit(1)
    tops = {i.filename.split("/")[0] for i in items}
    shared = len(tops) == 1 and all("/" in i.filename for i in items)
    for item in items:
        if shared:
            item.filename = item.filename.split("/", 1)[1]
        if item.filename.split("/")[0] != ".git":
            archive.extract(item, home + "/repo")
END
rm -f "$HOME/${UPLOAD}"
${FIRST_COMMIT}`,
};

export const installCrumb = (env: { CRUMB_RELEASE_URL?: string; CRUMB_RELEASE_SHA256?: string }) => `set -e
[ -x "$HOME/.elixpo/bin/crumb" ] && exit 0
mkdir -p "$HOME/.elixpo/bin" && cd "$HOME/.elixpo"
curl -fsSL --retry 2 --max-time 90 -o crumb.tar.gz ${quote(env.CRUMB_RELEASE_URL || CRUMB.url)}
echo ${quote(`${env.CRUMB_RELEASE_SHA256 || CRUMB.sha256}  crumb.tar.gz`)} | sha256sum -c - >/dev/null
tar xzf crumb.tar.gz -C bin ./crumb
rm crumb.tar.gz
chmod +x bin/crumb`;

const folder = (turn: string) => `.elixpo/turns/${turn}`;
export const requestFile = (turn: string) => `${folder(turn)}/request`;

/**
 * Starts Crumb on its own, away from the command that started it. Its events go
 * to a file and its exit code to another, so anyone can pick up reading later.
 * Starting the same turn twice does nothing the second time.
 */
export function launch(turn: string, options: { model: string; resume: string | null; seconds: number }) {
  // Crumb v1.9.0 cannot ask anyone here, so the other modes only refuse what they should ask about.
  const crumb = [
    `timeout -k 10 ${options.seconds} "$HOME/.elixpo/bin/crumb" exec --stream-json`,
    `--approvals full-access --model ${quote(`exec/${options.model}`)}`,
    options.resume ? `--resume ${quote(options.resume)}` : "",
    `-- "$(cat "$d/request")" >"$d/events" 2>"$d/errors"`,
  ].join(" ");
  const inner = `d="$HOME/${folder(turn)}"; echo $$ >"$d/pid"; cd "$HOME/repo"; ${crumb}; echo $? >"$d/exit.part"; mv "$d/exit.part" "$d/exit"`;
  return `cd "$HOME/${folder(turn)}" || exit 1
mkdir started 2>/dev/null || exit 0
nohup setsid bash -c ${quote(inner)} </dev/null >/dev/null 2>&1 &
for n in $(seq 50); do [ -s pid ] && exit 0; sleep 0.1; done
exit 1`;
}

/**
 * Prints a line with the exit code, or "-" while Crumb runs, or "gone" when it
 * vanished. After it come the events from byte `from` on. Waits for something to say.
 */
export const readOn = (
  turn: string,
  from: number,
  seconds: number,
  max: number,
) => `cd "$HOME/${folder(turn)}" || exit 1
state() { if [ -e exit ]; then head -c 20 exit; elif kill -0 "$(cat pid)" 2>/dev/null; then echo -; else sleep 0.3; head -c 20 exit 2>/dev/null || echo gone; fi; }
size() { stat -c %s events 2>/dev/null || echo 0; }
end=$((SECONDS + ${seconds}))
s=$(state)
while [ "$s" = - ] && [ "$(size)" -le ${from} ] && [ $SECONDS -lt $end ]; do sleep 0.25; s=$(state); done
echo "$s"
tail -c +${from + 1} events 2>/dev/null | head -c ${max}`;

export const lastErrors = (turn: string) => `tail -c 2000 "$HOME/${folder(turn)}/errors" 2>/dev/null`;

/** Ends Crumb and all it started, but not the shell that writes down the exit code. */
export const stop = (turn: string) => `leader=$(cat "$HOME/${folder(turn)}/pid" 2>/dev/null) || exit 0
signal() {
  for stat in /proc/[0-9]*/stat; do
    read -r line <"$stat" || continue
    pid=\${line%% *}; set -- \${line##*) }
    [ "$4" = "$leader" ] && [ "$pid" != "$leader" ] && kill "$SIG" "$pid"
  done 2>/dev/null
}
SIG=-TERM signal
for n in $(seq 20); do [ -e "$HOME/${folder(turn)}/exit" ] && exit 0; sleep 0.2; done
SIG=-KILL signal
exit 0`;

const GIT = "git -c core.quotepath=off -c core.fsmonitor=false";

/** Writes the project as it is now into a tree, without touching the person's own index. Prints its id. */
export const snapshot = (base: string) => `set -e
cd "$HOME/repo"
export GIT_INDEX_FILE="$HOME/.elixpo/index"
rm -f "$GIT_INDEX_FILE"
${GIT} read-tree ${quote(base)}
${GIT} add -A . >/dev/null 2>&1
${GIT} write-tree`;

const between = (kind: string, base: string, tree: string) =>
  `cd "$HOME/repo" && ${GIT} diff ${kind} --no-ext-diff --no-textconv --no-renames ${quote(base)} ${quote(tree)}`;
export const changedFiles = (base: string, tree: string) => between("--raw -z --abbrev=40", base, tree);
export const changedLines = (base: string, tree: string) => between("--numstat -z", base, tree);
export const patch = (base: string, tree: string, max: number) =>
  `${between("--binary", base, tree)} | head -c ${max + 1}`;

export const archive = (tree: string) =>
  `cd "$HOME/repo" && ${GIT} archive --format=zip -o "$HOME/.elixpo/project.zip" ${quote(tree)}`;
export const ARCHIVE = ".elixpo/project.zip";

/** Prints the contents of blobs, each after a line with its id, kind and size. */
export const contents = (ids: string[]) =>
  `cd "$HOME/repo" && printf '%s\\n' ${ids.map(quote).join(" ")} | ${GIT} cat-file --batch`;
