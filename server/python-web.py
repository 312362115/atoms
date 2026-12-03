import asyncio
import contextlib
import hashlib
import importlib.util
import io
import json
import pathlib
import re
import sys
import tempfile


MAX_RESULT = 480000
SOURCE_PATH = re.compile(r"(?:[A-Za-z0-9_\-][A-Za-z0-9_.\-]{0,63}/)*[A-Za-z0-9_\-][A-Za-z0-9_.\-]{0,63}\.(?:py|json|txt|yaml|yml)\Z")
PYTHON_PATH = re.compile(r"(?:[A-Za-z_]\w*/)*[A-Za-z_]\w*\.py\Z", re.ASCII)
ASGI_PROFILE = "python-asgi-v1"
DEPENDENCY_ROOT = pathlib.Path("/opt/atoms/python-asgi")
DEPENDENCY_LOCK = pathlib.Path("/opt/atoms/requirements-asgi.lock")


def validate_package(package):
    entry, files = package["entry"], package["files"]
    if not PYTHON_PATH.fullmatch(entry) or not isinstance(files, dict) or entry not in files or len(files) > 100:
        raise ValueError("invalid backend package")
    for path, source in files.items():
        if len(path) > 160 or not SOURCE_PATH.fullmatch(path) or not isinstance(source, str):
            raise ValueError("invalid backend file")
        if path.endswith(".py") and not PYTHON_PATH.fullmatch(path):
            raise ValueError("invalid Python module")
    return entry, files


def dependency_digest():
    if sys.version_info[:2] != (3, 12) or not (DEPENDENCY_ROOT / "fastapi" / "__init__.py").is_file():
        raise ValueError("Python ASGI dependency image is missing")
    return hashlib.sha256(DEPENDENCY_LOCK.read_bytes()).hexdigest()


def check_package(package, asgi=False):
    _, files = validate_package(package)
    for path, source in files.items():
        if path.endswith(".py"):
            try:
                compile(source, path, "exec", dont_inherit=True)
            except SyntaxError as error:
                message = re.sub(r"[\r\n\t]", " ", error.msg)[:160]
                return {"error": f"{path}:{error.lineno or 1}: {message}"}
    result = {"python": ".".join(str(part) for part in sys.version_info[:3])}
    if asgi:
        try:
            result["pythonDependencies"] = dependency_digest()
        except (OSError, ValueError):
            return {"error": "当前镜像缺少 Python ASGI 依赖"}
    return result


def request_input(request):
    route = request.get("route")
    operation = request["operation"]
    if operation not in {"read", "save"}:
        raise ValueError("unsupported operation")
    method = route["method"] if route else "GET" if operation == "read" else "PUT"
    path = route["path"] if route else "/_atoms/records"
    data = request["input"]
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
    return operation, method, path, data, payload


def json_result(output):
    result = json.loads(output.decode("utf-8"))
    if not isinstance(result, dict):
        raise ValueError("invalid application JSON response")
    return result


def wsgi_gateway(application, request):
    operation, method, path, data, payload = request_input(request)
    environ = {
        "REQUEST_METHOD": method,
        "SCRIPT_NAME": "",
        "PATH_INFO": path,
        "QUERY_STRING": "",
        "SERVER_NAME": "atoms-app.invalid",
        "SERVER_PORT": "80",
        "SERVER_PROTOCOL": "HTTP/1.1",
        "HTTP_HOST": "atoms-app.invalid",
        "CONTENT_TYPE": "application/json",
        "CONTENT_LENGTH": str(len(payload)),
        "wsgi.version": (1, 0),
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(payload),
        "wsgi.errors": sys.stderr,
        "wsgi.multithread": False,
        "wsgi.multiprocess": True,
        "wsgi.run_once": True,
        "atoms.rows": request["rows"],
        "atoms.input": data,
        "atoms.operation": operation,
    }
    output = bytearray()
    started = False

    def write(chunk):
        if not started or not isinstance(chunk, bytes) or len(output) + len(chunk) > MAX_RESULT:
            raise ValueError("invalid WSGI body")
        output.extend(chunk)

    def start_response(status, headers, exc_info=None):
        nonlocal started
        if started:
            if exc_info is not None:
                raise exc_info[1].with_traceback(exc_info[2])
            raise ValueError("duplicate WSGI headers")
        media = next((value for name, value in headers if name.lower() == "content-type"), "")
        if not re.fullmatch(r"2\d\d [^\r\n]+", status) or media.split(";", 1)[0].strip().lower() != "application/json":
            raise ValueError("WSGI application did not return successful JSON")
        started = True
        return write

    body = application(environ, start_response)
    try:
        for chunk in body:
            write(chunk)
    finally:
        close = getattr(body, "close", None)
        if close:
            close()
    if not started:
        raise ValueError("invalid WSGI JSON response")
    return json_result(output)


@contextlib.asynccontextmanager
async def asgi_lifespan(application):
    state = {}
    events, responses = asyncio.Queue(), asyncio.Queue()
    scope = {"type": "lifespan", "asgi": {"version": "3.0", "spec_version": "2.0"}, "state": state}

    async def run_lifespan():
        await application(scope, events.get, responses.put)

    lifecycle = asyncio.create_task(run_lifespan())

    async def exchange(phase, optional=False):
        await events.put({"type": "lifespan." + phase})
        response = asyncio.create_task(responses.get())
        try:
            await asyncio.wait({response, lifecycle}, return_when=asyncio.FIRST_COMPLETED)
            if not response.done():
                if optional:
                    return False
                raise ValueError("ASGI application exited during lifespan")
            if response.result().get("type") != "lifespan." + phase + ".complete":
                raise ValueError("ASGI application rejected lifespan")
            return True
        finally:
            if not response.done():
                response.cancel()
                await asyncio.gather(response, return_exceptions=True)

    try:
        supported = await exchange("startup", optional=True)
        try:
            yield state
        finally:
            if supported:
                await exchange("shutdown")
    finally:
        if not lifecycle.done():
            lifecycle.cancel()
        await asyncio.gather(lifecycle, return_exceptions=True)


async def asgi_gateway(application, request):
    operation, method, path, data, payload = request_input(request)
    async with asgi_lifespan(application) as state:
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "root_path": "",
            "query_string": b"",
            "server": ("atoms-app.invalid", 80),
            "client": None,
            "headers": [(b"host", b"atoms-app.invalid"), (b"content-type", b"application/json"),
                        (b"content-length", str(len(payload)).encode("ascii"))],
            "state": dict(state),
            "atoms.rows": request["rows"],
            "atoms.input": data,
            "atoms.operation": operation,
        }
        delivered = False
        complete = asyncio.Event()
        started = False
        output = bytearray()

        async def receive():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": payload, "more_body": False}
            await complete.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal started
            if message["type"] == "http.response.start" and not started:
                status = message.get("status")
                media = next((value for name, value in message.get("headers", []) if name.lower() == b"content-type"), b"")
                if type(status) is not int or not 200 <= status < 300 or media.split(b";", 1)[0].strip().lower() != b"application/json":
                    raise ValueError("ASGI application did not return successful JSON")
                started = True
            elif message["type"] == "http.response.body" and started and not complete.is_set():
                body = message.get("body", b"")
                if not isinstance(body, bytes) or len(output) + len(body) > MAX_RESULT:
                    raise ValueError("invalid ASGI body")
                output.extend(body)
                if not message.get("more_body", False):
                    complete.set()
            else:
                raise ValueError("invalid ASGI response sequence")

        await application(scope, receive, send)
        if not complete.is_set():
            raise ValueError("incomplete ASGI response")
        return json_result(output)


def run(request):
    artifact = request["artifact"]
    asgi = artifact.get("profile") == ASGI_PROFILE
    if asgi and artifact.get("pythonDependencies") != dependency_digest():
        raise ValueError("ASGI dependencies do not match the sealed version")
    package = json.loads(artifact["backend"])
    entry, files = validate_package(package)
    with tempfile.TemporaryDirectory(prefix="atoms-python-", dir="/tmp") as directory:
        root = pathlib.Path(directory)
        for path, source in files.items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(source, encoding="utf-8")
        entry_file = root / entry
        search = [str(entry_file.parent), str(root)]
        if asgi:
            search.insert(0, str(DEPENDENCY_ROOT))
        sys.path[:0] = search
        parts = pathlib.PurePosixPath(entry).parts[:-1]
        module_name = ".".join((*parts, "_atoms_entry"))
        spec = importlib.util.spec_from_file_location(module_name, entry_file)
        module = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = module
        spec.loader.exec_module(module)
        if asgi:
            application = getattr(module, "application", getattr(module, "app", None))
            return asyncio.run(asgi_gateway(application, request))
        return wsgi_gateway(module.application, request)


def main():
    print("atoms-guest-start", file=sys.stderr, flush=True)
    request = json.load(sys.stdin)
    with contextlib.redirect_stdout(sys.stderr):
        mode = sys.argv[1:]
        result = check_package(request, asgi=mode == ["--compile-asgi"]) if mode in (["--compile"], ["--compile-asgi"]) else run(request)
    output = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    if len(output.encode("utf-8")) > MAX_RESULT:
        raise ValueError("result limit")
    sys.stdout.write(output)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
