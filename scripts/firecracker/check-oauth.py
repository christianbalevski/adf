"""Exercise an independent Dex issuer with its disposable identity connector."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

import requests
from requests_oauthlib import OAuth2Session

os.chdir("/workspace/issuer")
os.umask(0o077)
issuer = "https://127.0.0.1:5556/dex"
cert = "cert.pem"


def authorize():
    # Drive the issuer's redirects locally. Only the final browser redirect
    # crosses the host tunnel, just as with a remote identity provider.
    url = Path("authorize").read_text()
    for _ in range(8):
        if url.startswith("http://127.0.0.1:"):
            print(url)
            return
        assert url.startswith(issuer + "/")
        response = requests.get(url, verify=cert, allow_redirects=False, timeout=20)
        assert response.is_redirect, response.status_code
        url = requests.compat.urljoin(url, response.headers["Location"])
    raise RuntimeError("Too many Dex redirects")


class Callback(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        params = parse_qs(urlsplit(self.path).query)
        if urlsplit(self.path).path != "/callback" or params.get("state") != [state]:
            self.send_error(400)
            return
        self.server.code = params["code"][0]
        self.send_response(200)
        self.end_headers()


def login():
    global state
    with HTTPServer(("127.0.0.1", 0), Callback) as server:
        callback = f"http://127.0.0.1:{server.server_port}/callback"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                        "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                        "-days", "1", "-out", cert, "-keyout", "key.pem"], check=True)
        Path("dex.json").write_text(json.dumps({
            "issuer": issuer, "storage": {"type": "memory"},
            "web": {"https": "127.0.0.1:5556", "tlsCert": cert, "tlsKey": "key.pem"},
            "staticClients": [{"id": "adf", "name": "ADF", "secret": "test-only", "redirectURIs": [callback]}],
            "connectors": [{"type": "mockCallback", "id": "test", "name": "Test"}],
            "oauth2": {"skipApprovalScreen": True},
        }))
        with open("dex.log", "w") as log, subprocess.Popen(
            ["./dex", "serve", "dex.json"], stdout=log, stderr=log
        ) as dex:
            try:
                for _ in range(100):
                    if dex.poll() is not None:
                        raise RuntimeError("Dex failed to start")
                    try:
                        requests.get(issuer + "/.well-known/openid-configuration", verify=cert, timeout=10).raise_for_status()
                        break
                    except requests.ConnectionError:
                        time.sleep(.2)
                client = OAuth2Session("adf", redirect_uri=callback, scope=["openid"])
                url, state = client.authorization_url(issuer + "/auth")
                Path("authorize").write_text(url)
                print(url, flush=True)
                server.timeout = 90
                server.handle_request()
                token = client.fetch_token(issuer + "/token", code=server.code, client_secret="test-only",
                                           verify=cert, timeout=30)
                assert token["access_token"] and token["id_token"]
                Path.home().joinpath("token.json").write_text(json.dumps(token))
            finally:
                dex.terminate()


if sys.argv[1:] == ["authorize"]:
    authorize()
else:
    login()
