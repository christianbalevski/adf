"""Run in the managed guest browser, including its real display and flags."""
import json
import time
from urllib.request import urlopen

import websocket

with urlopen("http://127.0.0.1:9222/json/list", timeout=15) as response:
    page = next(tab for tab in json.load(response) if tab["type"] == "page")
connection = websocket.create_connection(page["webSocketDebuggerUrl"], suppress_origin=True, timeout=300)
try:
    expression = """
    ['webgl', 'webgl2'].map(api => {
      const gl = document.createElement('canvas').getContext(api)
      if (!gl) return null
      gl.clearColor(0, 1, 0, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      const pixel = new Uint8Array(4)
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
      return Array.from(pixel)
    })"""
    # CDP can accept connections while the graphics process is starting.
    for request_id in range(1, 4):
        connection.send(json.dumps({"id": request_id, "method": "Runtime.evaluate",
                                    "params": {"expression": expression, "returnByValue": True}}))
        result = json.loads(connection.recv())
        pixels = result["result"]["result"]["value"]
        if pixels == [[0, 255, 0, 255]] * 2:
            print("WebGL 1 and 2 rendered successfully")
            break
        time.sleep(2)
    else:
        raise RuntimeError(f"WebGL 1/2 pixel readback failed: {pixels}")
finally:
    connection.close()
