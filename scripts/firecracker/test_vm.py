import io
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

import vm


class ProtocolTests(unittest.TestCase):
    def test_eof_leaves_output_and_exit_status_readable(self):
        with self.connection() as client:
            request = dict(op="exec", argv=[sys.executable, "-c",
                           "import sys, os; print(os.getenv('NAME'), sys.stdin.read()); sys.exit(9)"],
                           cwd="/", env={"NAME": "guest"}, timeout=3000)
            client.sendall(json.dumps(request).encode() + b"\n")
            with client.makefile("rb") as reader:
                self.assertEqual(reader.readline(), b"GO\n")
                vm.send(client, b"I", b"input")
                vm.send(client, b"E")
                self.assertEqual(vm.receive(reader), (b"O", b"guest input\n"))
                self.assertEqual(vm.receive(reader), (b"X", b"9"))

    def connection(self):
        client, guest = socket.socketpair()
        client.settimeout(5)

        def serve():
            with guest:
                vm.serve(guest)

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        return client

    def test_halt_ends_writers_before_the_flush(self):
        # Never signals real processes: this runs on development machines.
        steps = []
        busy = iter([False, False, True, True])
        with mock.patch.object(vm.os, "getppid", return_value=1), \
                mock.patch.object(vm.os, "kill", lambda pid, sig: steps.append((pid, sig))), \
                mock.patch.object(vm.os, "sync", lambda: steps.append("sync"), create=True), \
                mock.patch.object(vm, "idle", lambda: next(busy)), \
                mock.patch.object(vm.subprocess, "run", lambda argv, **_: steps.append(argv[-2:])), \
                self.connection() as client, client.makefile("rb") as reader:
            client.sendall(b'{"op": "halt"}\n')
            self.assertEqual(vm.receive(reader), (b"O", b"halted"))
        self.assertEqual(steps, [(-1, vm.signal.SIGTERM), (-1, vm.signal.SIGKILL), "sync", ["remount,ro", "/"]])

    def test_halt_is_refused_outside_the_guest(self):
        with mock.patch.object(vm.os, "getppid", return_value=2), \
                mock.patch.object(vm.os, "kill") as kill:
            with self.assertRaises(PermissionError):
                vm.halt()
        kill.assert_not_called()

    def halted_by(self, guest):
        """Run the supervisor's stop against a guest that answers with guest()."""
        client, server = socket.socketpair()

        def answer():
            with server, server.makefile("rb") as reader:
                reader.readline()
                guest(server)

        thread = threading.Thread(target=answer, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        machine = mock.Mock()
        with mock.patch.object(vm, "connect", return_value=client):
            flushed = vm.halt_guest(machine)
        machine.terminate.assert_called_once_with()
        return flushed

    def test_stop_waits_for_a_slow_flush(self):
        def slow(server):
            time.sleep(2.5)
            vm.send(server, b"O", b"halted")
        self.assertTrue(self.halted_by(slow))

    def test_stop_reports_a_guest_that_never_confirms(self):
        with mock.patch("sys.stderr"):
            self.assertFalse(self.halted_by(lambda server: None))

    def test_pid_one_preserves_flush_result_when_signalling_is_denied(self):
        for reply, expected in (("halted", 0), ("busy", vm.NOT_FLUSHED)):
            with self.subTest(reply=reply):
                machine = mock.Mock()
                machine.terminate.side_effect = PermissionError()
                with mock.patch.object(vm.os, "getpid", return_value=1), \
                        mock.patch.object(vm, "probe", return_value=reply), \
                        self.assertRaises(SystemExit) as exit_status:
                    vm.halt_guest(machine)
                self.assertEqual(exit_status.exception.code, expected)

    def test_non_init_cannot_leave_a_running_monitor_behind(self):
        machine = mock.Mock()
        machine.terminate.side_effect = PermissionError()
        with mock.patch.object(vm.os, "getpid", return_value=2), \
                mock.patch.object(vm, "probe", return_value="halted"), \
                self.assertRaises(PermissionError):
            vm.halt_guest(machine)

    def test_binary_tree_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "src"
            src.mkdir()
            (src / "empty").mkdir()
            (src / "data").write_bytes(bytes(range(256)) * 512)
            (src / "data").chmod(0o755)
            (src / "private").write_bytes(b"private")
            (src / "private").chmod(0o600)
            with self.connection() as client, client.makefile("rb") as reader:
                client.sendall(json.dumps(dict(op="get", path=str(src))).encode() + b"\n")
                vm.receive_tree(reader, Path(tmp) / "out")
            self.assertEqual((Path(tmp) / "out/data").read_bytes(), (src / "data").read_bytes())
            self.assertTrue((Path(tmp) / "out/empty").is_dir())
            self.assertEqual((Path(tmp) / "out/data").stat().st_mode & 0o7777, 0o700)
            self.assertEqual((Path(tmp) / "out/private").stat().st_mode & 0o7777, 0o600)

    def test_untrusted_guest_paths_cannot_escape_staging(self):
        for part in ["..", "/tmp", "dir/file", "C:\\file", "."]:
            with tempfile.TemporaryDirectory() as tmp:
                data = json.dumps([part, "file"]).encode()
                stream = io.BytesIO(vm.HEADER.pack(b"D", 2) + b"[]" + vm.HEADER.pack(b"F", len(data)) + data)
                with self.assertRaisesRegex(ValueError, "Invalid file name"):
                    vm.receive_tree(stream, Path(tmp) / "out")
                self.assertFalse((Path(tmp) / "file").exists())
