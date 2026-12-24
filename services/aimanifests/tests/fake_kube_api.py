# SPDX-License-Identifier: Apache-2.0

"""A stand-in Kubernetes API that answers every GET with an empty list.

    python tests/fake_kube_api.py 18099

CI runs it beside the image to prove the inventory client the image carries can
actually read an API as a non-root user with a read-only filesystem. It is not a
model of the API; the adapter's own tests cover what it does with the answers.
"""

import http.server
import json
import sys


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"kind": "NodeList", "metadata": {"resourceVersion": "7"}, "items": []}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
