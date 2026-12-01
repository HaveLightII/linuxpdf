"""Serve a one-page PDF and a same-origin HTTPS form-response probe."""

import argparse
import io
import secrets
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from pdfrw import PdfArray, PdfDict, PdfName, PdfObject, PdfString, PdfWriter

from gen_pdf import create_button, create_field, create_page, create_text


def js_action(code):
    return PdfDict(S=PdfName.JavaScript, JS=PdfString.encode(code))


def make_pdf():
    page = create_page(480, 220)
    page.Contents = PdfDict(stream="\n".join([
        create_text(20, 185, 16, "LinuxPDF form-response probe"),
        create_text(20, 153, 11, "Click Send once. Keep this document open."),
        create_text(20, 60, 10, "Result read by document JavaScript:"),
    ]))
    status = create_field("status", 20, 30, 440, 24, "Waiting for document JavaScript")
    status.Ff = 1
    reply = create_field("reply", 0, 0, 1, 1)
    reply.Ff = 0  # An empty reply must not invalidate the outgoing form.
    reply.F = 2  # Hidden destination for the returned FDF value.
    button = create_button("send", 20, 90, 120, 32, "Send")
    button.AA.U = js_action("""
        try {
            this.getField("reply").value = "";
            this.getField("status").value = "Submitted; waiting for FDF reply";
            sentAt = Date.now();
            this.submitForm("/challenge", true, true);
        } catch (e) { this.getField("status").value = String(e); }
    """)
    page.AA = PdfDict(O=js_action("""
        this.getField("reply").value = "control";
        var sentAt = 0;
        function checkReply() {
            var value = this.getField("reply").valueAsString;
            if (value == "control") {
                this.getField("reply").value = "";
                this.getField("status").value = "Ready";
            } else if (value) {
                this.getField("status").value = "Received " + value;
            } else if (sentAt && Date.now() - sentAt >= 10000) {
                this.getField("status").value = "No FDF reply after 10 seconds";
                sentAt = 0;
            }
        }
        var poll = app.setInterval("checkReply()", 500);
    """))
    fields = PdfArray([status, reply, button])
    for field in fields:
        field.indirect = True
    page.Annots = fields
    writer = PdfWriter()
    writer.addpage(page)
    writer.trailer.Root.AcroForm = PdfDict(
        Fields=fields, DR=page.Resources, DA=PdfString.encode("/F1 12 Tf 0 g"),
        NeedAppearances=PdfObject("true"),
    )
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


class ProbeHandler(BaseHTTPRequestHandler):
    def send_bytes(self, content_type, body):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/probe.pdf":
            self.send_error(404)
            return
        self.send_bytes("application/pdf", make_pdf())

    def do_POST(self):
        if self.path != "/challenge":
            self.send_error(404)
            return
        nonce = secrets.token_hex(16)
        body = (
            "%FDF-1.2\n1 0 obj\n<< /FDF << /Fields ["
            f"<< /T (reply) /V ({nonce}) >>"
            "] >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"
        )
        self.send_bytes("application/vnd.fdf", body.encode("ascii"))
        print(f"Challenge sent. Expected PDF result: Received {nonce}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cert", required=True, help="PEM certificate for localhost")
    parser.add_argument("--key", required=True, help="PEM private key")
    parser.add_argument("--port", type=int, default=8443)
    args = parser.parse_args()
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(args.cert, args.key)
    with ThreadingHTTPServer(("127.0.0.1", args.port), ProbeHandler) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        print(f"Open https://localhost:{server.server_port}/probe.pdf", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
