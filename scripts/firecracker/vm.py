"""ADF microVM. Only the supervisor initiates control connections.
The guest handles requests in separate processes and reaps orphans as PID 1.
"""
import base64
import ipaddress
import json
import os
from pathlib import Path
import selectors
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

PORT = 5050
SOCKET = "/opt/adf/run/vsock"
CHUNK = 65536
HEADER = struct.Struct("!cI")
# Separate volume, so the disk outlives the supervisor container and image.
DISK = "disk/guest.ext4"
# Less than the engine's stop timeout (vmStopSeconds in firecracker.ts).
HALT_TIMEOUT = 50
# Exit status after a stop that could not confirm the flush.
NOT_FLUSHED = 75


def send(sock, kind, data=b""):
    sock.sendall(HEADER.pack(kind, len(data)) + data)


def receive(reader):
    header = reader.read(HEADER.size)
    if len(header) != HEADER.size:
        raise EOFError("Guest closed the connection")
    kind, length = HEADER.unpack(header)
    if length > CHUNK:
        raise ValueError("Oversized guest frame")
    data = reader.read(length)
    if len(data) != length:
        raise EOFError("Incomplete guest frame")
    return kind, data


def send_tree(sock, source):
    def walk(path):
        if path.is_symlink():
            raise ValueError("Links cannot cross the VM boundary")
        name = json.dumps(path.relative_to(source).parts).encode()
        if path.is_dir():
            send(sock, b"D", name)
            for child in path.iterdir():
                walk(child)
        elif path.is_file():
            # Only the owner needs access. Never import setuid, setgid or
            # permissions for other users from either side of the boundary.
            send(sock, b"F", name)
            send(sock, b"M", bytes([(path.stat().st_mode >> 6) & 7]))
            with path.open("rb") as handle:
                while chunk := handle.read(CHUNK):
                    send(sock, b"B", chunk)
            send(sock, b"E")
        else:
            raise ValueError("Expected a regular file or directory")
    walk(source)
    send(sock, b"Z")


def receive_tree(reader, dest):
    # The supervisor always writes a new tree under its own private staging
    # directory. Only regular files and directories, no tar extraction or links.
    total = 0
    for index in range(10001):
        kind, raw = receive(reader)
        if kind == b"Z" and index:
            return
        if kind not in (b"D", b"F"):
            raise ValueError("Invalid file frame")
        parts = json.loads(raw)
        if not isinstance(parts, list) or bool(parts) != bool(index) or len(parts) > 128:
            raise ValueError("Invalid tree")
        for part in parts:
            if not isinstance(part, str) or part in ("", ".", "..") or any(c in part for c in "/\\:\x00"):
                raise ValueError("Invalid file name")
        path = dest.joinpath(*parts)
        if kind == b"D":
            path.mkdir(parents=True, exist_ok=True)
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        kind, mode = receive(reader)
        if kind != b"M" or len(mode) != 1 or mode[0] > 7:
            raise ValueError("Invalid file mode")
        with path.open("wb") as handle:
            os.fchmod(handle.fileno(), mode[0] << 6)
            while True:
                kind, chunk = receive(reader)
                if kind == b"E":
                    break
                total += len(chunk)
                if kind != b"B" or total > 256 * 1024 * 1024:
                    raise ValueError("Invalid or oversized file transfer")
                handle.write(chunk)
    raise ValueError("Too many files")


def execute(sock, request):
    timeout = int(request["timeout"]) / 1000
    deadline = time.monotonic() + timeout if timeout else None
    process = subprocess.Popen(
        request["argv"], cwd=request["cwd"], env={**os.environ, **request["env"]},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
    )
    # Firecracker vsock can close both directions on a host half-close.
    # Frame stdin EOF explicitly so the guest can still return output.
    def forward():
        try:
            with sock.makefile("rb") as reader, process.stdin as pipe:
                while True:
                    kind, chunk = receive(reader)
                    if kind != b"I":
                        break
                    pipe.write(chunk)
                    pipe.flush()
        except (OSError, EOFError):
            pass

    threading.Thread(target=forward, daemon=True).start()
    try:
        with selectors.DefaultSelector() as streams:
            streams.register(process.stdout, selectors.EVENT_READ, b"O")
            streams.register(process.stderr, selectors.EVENT_READ, b"R")
            while streams.get_map():
                left = None if deadline is None else deadline - time.monotonic()
                if left is not None and left <= 0:
                    raise TimeoutError("Guest command timed out")
                for key, _ in streams.select(left):
                    chunk = os.read(key.fd, CHUNK)
                    if chunk:
                        send(sock, key.data, chunk)
                    else:
                        streams.unregister(key.fd)
            status = process.wait(timeout=None if deadline is None else max(0, deadline - time.monotonic()))
            send(sock, b"X", str(status).encode())
    except BaseException:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        raise
    finally:
        process.stdout.close()
        process.stderr.close()


def idle(relay=None):
    ignored = {1, os.getpid()}
    if relay:
        # The gateway has one dedicated guest exec handler. Do not exempt
        # any other Node process or any children the gateway launches.
        gateway = Path("/proc") / str(int(relay))
        try:
            if (gateway / "cmdline").read_bytes().rstrip(b"\0") != b"adf-https":
                return False
            parent = next(line for line in (gateway / "status").read_text().splitlines() if line.startswith("PPid:"))
            ignored.update((int(relay), int(parent.split()[1])))
        except (OSError, StopIteration, ValueError):
            return False
    for proc in Path("/proc").glob("[0-9]*"):
        if int(proc.name) in ignored:
            continue
        try:
            if (proc / "cmdline").read_bytes():
                return False
        except FileNotFoundError:
            pass
    return True


def halt(grace=5):
    """End everything that can still write, then flush the disk. A flush
    alone would miss what programs write while they shut down."""
    if os.getppid() != 1:
        raise PermissionError("Only the guest's init can halt it")
    for sig, wait in ((signal.SIGTERM, grace), (signal.SIGKILL, 2)):
        try:
            # Every process except init and this one.
            os.kill(-1, sig)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + wait
        while not idle() and time.monotonic() < deadline:
            time.sleep(0.05)
    os.sync()
    # Leaves a clean filesystem. The data is already safe if this fails.
    subprocess.run(["mount", "-o", "remount,ro", "/"], stdin=subprocess.DEVNULL, check=False)


def serve(sock):
    # Read exactly the header. Subsequent stdin bytes belong to the child.
    with sock.makefile("rb") as reader:
        header = reader.readline(262144)
        if not header.endswith(b"\n"):
            raise ValueError("Invalid request")
        request = json.loads(header)
        op = request["op"]
        if op == "exec":
            sock.sendall(b"GO\n")
            execute(sock, request)
        elif op == "put":
            receive_tree(reader, Path(request["path"]))
            send(sock, b"X", b"0")
        elif op == "get":
            send_tree(sock, Path(request["path"]))
        elif op == "idle":
            send(sock, b"O", b"idle" if idle(request.get("relay")) else b"busy")
        elif op == "ready":
            send(sock, b"O", b"ready")
        elif op == "halt":
            halt()
            send(sock, b"O", b"halted")


def guest():
    def reap(*_):
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            pass

    signal.signal(signal.SIGCHLD, reap)
    tap = os.environ.pop("ADF_TAP", None) == "1"
    with socket.socket(socket.AF_INET if tap else socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.bind(("192.0.2.2" if tap else socket.VMADDR_CID_ANY, PORT))
        listener.listen()
        while True:
            conn, _ = listener.accept()
            with conn:
                if os.fork() == 0:
                    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
                    listener.close()
                    try:
                        serve(conn)
                    except Exception as error:
                        send(conn, b"R", str(error).encode()[:CHUNK])
                        send(conn, b"X", b"1")
                    finally:
                        os._exit(0)


def connect():
    if os.getenv("ADF_VM_VMM") == "qemu":
        return socket.create_connection(("192.0.2.2", PORT), timeout=2)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(2)
        sock.connect(SOCKET)
        sock.sendall(f"CONNECT {PORT}\n".encode())
        with sock.makefile("rb") as reader:
            if not reader.readline(64).startswith(b"OK "):
                raise ConnectionError("No guest vsock listener")
        return sock
    except BaseException:
        sock.close()
        raise


def probe(op, timeout=2, **options):
    with connect() as sock, sock.makefile("rb") as reader:
        sock.settimeout(timeout)
        sock.sendall(json.dumps({"op": op, **options}).encode() + b"\n")
        kind, data = receive(reader)
        if kind != b"O":
            raise ValueError("Guest probe failed")
        return data.decode()


def seed():
    """Copy the image's pristine disk into an empty volume. An existing disk
    is never replaced. The rename makes an interrupted copy start over."""
    subprocess.run(["sh", "-c", 'test -e "$1" || { cp --sparse=always guest.ext4 "$1.new" && '
                    'sync "$1.new" && mv "$1.new" "$1"; }', "seed", DISK],
                   check=True, user=65532, group=65532, extra_groups=[])


def halt_guest(vm):
    try:
        flushed = probe("halt", HALT_TIMEOUT) == "halted"
    except Exception as error:
        print("Guest did not confirm the flush:", error, file=sys.stderr)
        flushed = False
    try:
        vm.terminate()
    except PermissionError:
        # Some Linux profiles deny signalling the VMM. Exiting as PID 1
        # tears down the private PID namespace, including the VMM. Keep
        # the guest's acknowledgement as the only evidence of a flush.
        if os.getpid() != 1:
            raise
        raise SystemExit(0 if flushed else NOT_FLUSHED) from None
    return flushed


def jail(config):
    # Never let the previous VMM supply paths to a privileged restart.
    # /srv/jailer is a new, private tmpfs on every container start.
    root = Path("/srv/jailer/firecracker/adf/root")
    root.mkdir(parents=True)
    # The jailer takes ownership of /run and resets its permissions.
    # Keep the group-accessible vsock directory separate.
    for source in (DISK, "kernel", "run"):
        target = root / ("control" if source == "run" else Path(source).name)
        if source == "run":
            target.mkdir()
        else:
            target.touch()
        subprocess.run(["mount", "--bind", os.path.abspath(source), target], check=True)
    config["vsock"]["uds_path"] = "/control/vsock"
    (root / "config.json").write_text(json.dumps(config))
    return ["./jailer", "--id", "adf", "--exec-file", "/opt/adf/firecracker",
            "--uid", "65532", "--gid", "65532", "--", "--no-api", "--config-file", "config.json"]


def qemu(args, ram):
    arch = os.uname().machine
    # Avoid advertising AVX to Mesa's JIT under x86 software emulation.
    machine, bus, cpu = {
        "aarch64": ("virt,gic-version=3", "device", "max"),
        "x86_64": ("q35", "pci", "Nehalem"),
    }[arch]
    return [f"qemu-system-{arch}", "-machine", machine, "-accel", "tcg", "-cpu", cpu,
            "-m", ram, "-nodefaults", "-no-user-config", "-display", "none", "-no-reboot",
            "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
            "-kernel", "kernel", "-append", args + " ADF_TAP=1",
            "-drive", f"if=none,id=root,file={DISK},format=raw",
            "-device", f"virtio-blk-{bus},drive=root",
            "-netdev", "tap,id=net,ifname=adftap,script=no,downscript=no",
            "-device", f"virtio-net-{bus},netdev=net"]


def drop_privileges(gid):
    os.setgroups([])
    os.setgid(gid)
    os.setuid(65532)


def boot():
    mode = os.environ["ADF_VM_VMM"]
    if mode not in ("firecracker", "jailer", "qemu"):
        raise ValueError("Unknown virtual machine monitor")
    ram = os.environ["ADF_VM_RAM"]
    seed()
    args = "root=/dev/vda rw rootwait init=/opt/adf/init reboot=k panic=1 8250.nr_uarts=0"
    dns = ""
    if os.environ["ADF_VM_NETWORK"] == "public":
        servers = (line.split()[1] for line in Path("/etc/resolv.conf").read_text().splitlines()
                   if line.startswith("nameserver ") and ":" not in line)
        dns = ipaddress.IPv4Address(next(servers))
        if dns.is_loopback or dns.is_link_local or dns.is_unspecified or dns.is_multicast:
            raise ValueError("The engine needs a routable IPv4 DNS server")
        args += f" ADF_DNS={dns}"
    if dns or mode == "qemu":
        subprocess.run(["./network.sh", str(dns), mode], check=True)

    if mode == "qemu":
        drop_privileges(65532)
        command = qemu(args, ram)
    else:
        config = {
            "boot-source": {"kernel_image_path": "kernel", "boot_args": args},
            "drives": [{"drive_id": "rootfs", "path_on_host": "guest.ext4" if mode == "jailer" else DISK,
                        "is_root_device": True, "is_read_only": False}],
            "machine-config": {"vcpu_count": 1, "mem_size_mib": int(ram)},
            "vsock": {"guest_cid": 3, "uds_path": SOCKET},
        }
        if dns:
            config["network-interfaces"] = [{"iface_id": "eth0", "host_dev_name": "adftap"}]
        if mode == "jailer":
            command = jail(config)
        else:
            drop_privileges(os.stat("/dev/kvm").st_gid)
            Path("run/config.json").write_text(json.dumps(config))
            command = ["./firecracker", "--no-api", "--config-file", "run/config.json"]
        Path(SOCKET).unlink(missing_ok=True)

    os.umask(0o007)
    vm = subprocess.Popen(command, stdin=subprocess.DEVNULL)
    if mode == "jailer":
        # Jailer itself drops privileges before exec. PID 1 also drops them
        # before communicating with the guest or handling shutdown.
        drop_privileges(65532)

    flushed = None

    def stop(*_):
        nonlocal flushed
        # The engine repeats the signal if asked to stop twice.
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        flushed = halt_guest(vm)

    signal.signal(signal.SIGTERM, stop)
    code = vm.wait()
    return code if flushed is None else 0 if flushed else NOT_FLUSHED


def relay(sock, reader, cwd, timeout, argv):
    env = json.loads(base64.b64decode(os.getenv("ADF_GUEST_ENV", "e30=")))
    request = dict(op="exec", env=env, cwd=cwd, timeout=timeout, argv=argv)
    sock.sendall(json.dumps(request).encode() + b"\n")
    if reader.readline(4) != b"GO\n":
        raise ValueError("Guest did not acknowledge exec")

    def forward():
        try:
            while data := os.read(0, CHUNK):
                send(sock, b"I", data)
            send(sock, b"E")
        except OSError:
            pass

    threading.Thread(target=forward, daemon=True).start()
    while True:
        kind, data = receive(reader)
        if kind == b"X":
            return int(data)
        if kind not in (b"O", b"R"):
            raise ValueError("Invalid guest output")
        stream = sys.stdout if kind == b"O" else sys.stderr
        stream.buffer.write(data)
        stream.flush()


def client(op, *args):
    # Podman exec inherits the setup capabilities on every invocation.
    # Transfers need the UID that owns the staging directory, but no client
    # needs any capabilities while decoding untrusted guest responses.
    import ctypes
    lib = ctypes.CDLL("libcap.so.2")
    lib.cap_init.restype = ctypes.c_void_p
    caps = ctypes.c_void_p(lib.cap_init())
    if not caps or lib.cap_set_proc(caps) != 0:
        raise PermissionError("Cannot drop supervisor capabilities")
    lib.cap_free(caps)
    if op == "ready":
        deadline = time.monotonic() + 120
        while True:
            try:
                if probe(op) == "ready":
                    print("ready")
                    return
            except (OSError, EOFError):
                pass
            if time.monotonic() >= deadline:
                raise TimeoutError("Guest readiness timed out")
            time.sleep(0.1)
    if op == "idle":
        print(probe(op, relay=int(args[0]) if args else None))
        return
    with connect() as sock, sock.makefile("rb") as reader:
        sock.settimeout(None)
        if op == "exec":
            return relay(sock, reader, args[0], args[1], args[2:])
        local, path = args
        sock.settimeout(90)
        sock.sendall(json.dumps(dict(op=op, path=path)).encode() + b"\n")
        if op == "put":
            send_tree(sock, Path(local))
            if receive(reader) != (b"X", b"0"):
                raise OSError("Guest rejected transfer")
        elif op == "get":
            receive_tree(reader, Path(local))


if __name__ == "__main__":
    mode, *params = sys.argv[1:]
    if mode == "guest":
        guest()
    elif mode == "boot":
        sys.exit(boot())
    else:
        sys.exit(client(mode, *params))
