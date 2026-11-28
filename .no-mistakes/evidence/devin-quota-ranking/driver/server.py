import http.server, json, os, sys
RESP = os.environ["LAB_RESP"]; REQLOG = os.environ["LAB_REQLOG"]; PORTFILE = os.environ["LAB_PORTFILE"]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        with open(REQLOG, "a") as f:
            f.write(json.dumps({"path": self.path, "auth_present": bool(self.headers.get("Authorization")), "bytes": len(body)}) + "\n")
        data = open(RESP, "rb").read()
        self.send_response(200 if self.path == "/v1/systemone" else 404)
        self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(data))); self.end_headers()
        self.wfile.write(data)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(PORTFILE, "w").write(str(s.server_address[1]))
s.serve_forever()
