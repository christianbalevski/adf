import io
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest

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
