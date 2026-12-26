/**
 * Runs Python cells in the sandbox and keeps their variables. `python3 runner.py
 * cell.py 60` starts a background copy of itself when there is none, hands it the
 * cell and prints one JSON line with the result. A cell over its time limit takes
 * the background copy, and so the variables, down with it.
 */
export const PYTHON_RUNNER = String.raw`import ast, json, os, signal, socket, subprocess, sys, tempfile, time, traceback

HERE = os.path.dirname(os.path.abspath(__file__))
SOCKET = os.path.join(HERE, "python.sock")
WORK = os.path.join(os.path.dirname(HERE), "work")
MAX_OUTPUT = 24000


def snapshot():
    found = {}
    for folder, names, files in os.walk(WORK):
        names[:] = [n for n in names if not n.startswith(".") and n != "__pycache__"]
        for name in files:
            path = os.path.join(folder, name)
            try:
                info = os.stat(path)
            except OSError:
                continue
            if not name.startswith(".") and not os.path.islink(path):
                found[os.path.relpath(path, WORK)] = (info.st_mtime_ns, info.st_size)
        if len(found) > 5000:
            break
    return found


def show_figures(names):
    plots = sys.modules.get("matplotlib.pyplot")
    if plots is None:
        return
    drawn = any(n.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg")) for n in names)
    for number in plots.get_fignums():
        if not drawn:
            index = 1
            while os.path.exists(os.path.join(WORK, "chart-%d.png" % index)):
                index += 1
            plots.figure(number).savefig(os.path.join(WORK, "chart-%d.png" % index), dpi=150, bbox_inches="tight")
    plots.close("all")


def execute(source, scope):
    try:
        tree = ast.parse(source, "cell.py")
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        exec(compile(tree, "cell.py", "exec"), scope)
        if last is not None:
            value = eval(compile(ast.Expression(last.value), "cell.py", "eval"), scope)
            if value is not None:
                print(value)
        return True
    except SystemExit:
        return True
    except BaseException as error:
        frames = traceback.extract_tb(error.__traceback__)
        own = [f for f in frames if f.filename != os.path.abspath(__file__)]
        if own and not isinstance(error, SyntaxError):
            print("Traceback (most recent call last):\n" + "".join(traceback.format_list(own[-8:])), end="")
        print("".join(traceback.format_exception_only(type(error), error)), end="")
        return False


def serve():
    os.makedirs(WORK, exist_ok=True)
    os.chdir(WORK)
    os.environ["MPLBACKEND"] = "Agg"
    sys.path.insert(0, WORK)
    server = socket.socket(socket.AF_UNIX)
    server.bind(SOCKET)
    os.chmod(SOCKET, 0o600)
    server.listen(1)
    scope = {"__name__": "__main__", "__builtins__": __builtins__}
    while True:
        client, _ = server.accept()
        with client:
            source = open(client.makefile("r").readline().strip(), encoding="utf-8").read()
            before = snapshot()
            with tempfile.TemporaryFile() as log:
                sys.stdout.flush()
                sys.stderr.flush()
                kept = os.dup(1), os.dup(2)
                os.dup2(log.fileno(), 1)
                os.dup2(log.fileno(), 2)
                try:
                    ok = execute(source, scope)
                    try:
                        show_figures([n for n, v in snapshot().items() if before.get(n) != v])
                    except Exception as error:
                        print("The chart could not be drawn: %s" % error)
                    sys.stdout.flush()
                    sys.stderr.flush()
                finally:
                    os.dup2(kept[0], 1)
                    os.dup2(kept[1], 2)
                    os.close(kept[0])
                    os.close(kept[1])
                size = log.seek(0, 2)
                log.seek(0)
                if size > MAX_OUTPUT:
                    output = log.read(MAX_OUTPUT * 2 // 3).decode("utf-8", "replace") + "\n[...]\n"
                    log.seek(size - MAX_OUTPUT // 3)
                    output += log.read().decode("utf-8", "replace")
                else:
                    output = log.read().decode("utf-8", "replace")
            files = [{"path": n, "size": v[1]} for n, v in sorted(snapshot().items()) if before.get(n) != v]
            client.sendall(json.dumps({"ok": ok, "output": output, "files": files[:40]}).encode())


def connect():
    client = socket.socket(socket.AF_UNIX)
    client.connect(SOCKET)
    return client


def stop(process_id):
    try:
        os.killpg(process_id, signal.SIGKILL)
    except (OSError, ValueError):
        pass


def ask(cell, limit):
    lock = os.path.join(HERE, "python.pid")
    fresh = False
    try:
        client = connect()
    except OSError:
        fresh = True
        if os.path.exists(SOCKET):
            os.unlink(SOCKET)
        child = subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "serve"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        with open(lock, "w") as out:
            out.write(str(child.pid))
        for _ in range(100):
            try:
                client = connect()
                break
            except OSError:
                time.sleep(0.05)
        else:
            return {"ok": False, "output": "Python did not start.", "files": [], "fresh": True}
    client.settimeout(limit)
    received = b""
    try:
        client.sendall((os.path.abspath(cell) + "\n").encode())
        while True:
            part = client.recv(65536)
            if not part:
                break
            received += part
        result = json.loads(received)
    except socket.timeout:
        stop(int(open(lock).read()))
        result = {"ok": False, "output": "Stopped after %d seconds." % limit, "files": [], "lost": True}
    except (OSError, ValueError):
        result = {"ok": False, "output": "Python stopped unexpectedly. It may have run out of memory.", "files": [], "lost": True}
    result["fresh"] = fresh
    return result


if sys.argv[1] == "serve":
    serve()
else:
    print(json.dumps(ask(sys.argv[1], int(sys.argv[2]))))
`;
