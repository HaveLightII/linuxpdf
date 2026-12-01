# LinuxPDF

This is Linux running inside a PDF file via a RISC-V emulator, which is based on [TinyEMU](https://bellard.org/tinyemu/).

Try it here: [linux.pdf](https://linux.doompdf.dev/linux.pdf)

https://github.com/user-attachments/assets/7e992dd1-41a5-4d32-87cc-878b395e3d92

See also: [DoomPDF](https://github.com/ading2210/doompdf)

## Explanation

This works in a very similar way to my previous [DoomPDF](https://github.com/ading2210/doompdf) project.

You might expect PDF files to only be comprised of static documents, but surprisingly, the PDF file format supports Javascript with its own separate standard library. Modern browsers (Chromium, Firefox) implement this as part of their PDF engines. However, the APIs that are available in the browser are much more limited. 

The full specfication for the JS in PDFs was only ever implemented by Adobe Acrobat, and it contains some ridiculous things like the ability to do [3D rendering](https://opensource.adobe.com/dc-acrobat-sdk-docs/library/jsapiref/JS_API_AcroJS.html#annot3d), make [HTTP requests](https://opensource.adobe.com/dc-acrobat-sdk-docs/library/jsapiref/JS_API_AcroJS.html#net-http), and [detect every monitor connected to the user's system](https://opensource.adobe.com/dc-acrobat-sdk-docs/library/jsapiref/JS_API_AcroJS.html#monitor). However, on Chromium and other browsers, only a tiny subset of this API was ever implemented, due to obvious security concerns. With this, we can do whatever computation we want, just with some very limited IO.

C code can be compiled to run within a PDF using an old version of Emscripten that targets [asm.js](https://en.wikipedia.org/wiki/Asm.js) instead of WebAssembly. With this, I can compile a modified version of the TinyEMU RISC-V emulator to asm.js, which can be run within the PDF. For the input and output, I reused the same display code that I used for DoomPDF. It works by using a separate text field for each row of pixels in the screen, whose contents are set to various ASCII characters. For inputs, there is a virtual keyboard implemented with a bunch of buttons, and a text box you can type in to send keystrokes to the VM.

The largest problem here is with the emulator's performance. For example, the Linux kernel takes about 30-60 seconds to boot up within the PDF, which over 100x slower than normal. Unfortunately, there's no way to fix this, since the version of V8 that Chrome's PDF engine uses has its [JIT compiler disabled](https://source.chromium.org/chromium/_/pdfium/pdfium/+/012fe571c9fe430da68dbcd2f5ba21758db0ae15:fpdfsdk/fpdf_view.cpp;l=1211-1214;drc=b69783fd189976dd4625c7dcd9c07921b94d4a3c;bpv=0;bpt=0), destroying its performance.

For the root filesystem, there are both 64 and 32 bit versions possible. The default is a 32 bit buildroot system (which was prebuilt and taken from the original TinyEMU examples), and also a 64 bit Alpine Linux system. The 64 bit emulator is about twice as slow however, so it's normally not used. 

## Build Instructions

Clone this repository and run the following commands:
```
python3 -m venv .venv
source .venv/bin/activate
pip3 install -r requirements.txt
./build.sh
```
If you want to build the 64 bit rather than 32 bit version, edit `build.sh` and change the `BITS="32"` line.

The `build.sh` script will download Emscripten `1.39.20` automatically. You must be on Linux to build this. 

The generated files will be in the `out/` directory. Then you can run `(cd out; python3 -m http.server)` to serve the files on a web server.

## Networked Alpine x86 in the project PDF reader

Run these commands from the repository root on Linux. Use the Python environment from the build instructions above, curl, Node.js 24 with npm, and `qemu-system-i386` with its user-mode networking backend (Debian/Ubuntu package `qemu-system-x86`).

```sh
./build.sh ish-x86
npm ci --prefix reader --omit=optional --ignore-scripts
node reader/server.mjs --pdf out/ish-x86.pdf
```

Open the printed local URL in Chromium. The reader uses PDF.js to render the page, boots its embedded kernel and Alpine 3.23.8 x86 minirootfs with v86, and places the serial terminal in the PDF's terminal field. The x86 CPU runs in the browser. The local server bridges the guest's virtio Ethernet frames over WebSocket to QEMU user-mode NAT. One reader tab can use the relay at a time. Closing or reloading the tab discards the guest's in-memory filesystem.

In the PDF terminal, run `apk --print-arch` (expected `x86`), `nslookup dl-cdn.alpinelinux.org`, then `apk update && apk add openssh-client && ssh -V`. Alpine x86 packages use the same 32-bit architecture as iSH. The guest uses its own Linux kernel and Alpine release. Match package versions and library dependencies when copying individual executables from iSH.

### Incoming TCP and UDP

Start the reader with one `--forward PROTOCOL:HOST_IPV4:HOST_PORT:GUEST_PORT` per service. This example forwards two loopback ports. For access from another computer, specify the reader host's reachable LAN IPv4 address in the forwarding rule and connect to that address from the client.

```sh
node reader/server.mjs --forward tcp:127.0.0.1:18080:8080 --forward udp:127.0.0.1:18081:8081
```

To test both directions, start two echo services in the PDF terminal.

```sh
apk add socat
socat TCP4-LISTEN:8080,reuseaddr,fork EXEC:/bin/cat &
socat UDP4-RECVFROM:8081,fork EXEC:/bin/cat &
```

Run these commands on the reader host. Each command should print its input string.

```sh
printf 'tcp-check\n' | socat -T2 - TCP4:127.0.0.1:18080
printf 'udp-check\n' | socat -T2 - UDP4:127.0.0.1:18081
```

The guest uses `10.0.2.15/24`, gateway `10.0.2.2`, and DNS `10.0.2.3`. The default configuration publishes no guest ports. The PDF build pins the guest downloads by SHA-256 and caches them in `build/ish-x86`.

## Testing Chromium's built-in PDF viewer

The standalone probe tests whether a PDF script can read a server-generated value in the same open document. Run it with the project's Python environment and a TLS certificate that Chrome trusts for `localhost`.

```sh
.venv/bin/python probe_pdf_network.py --cert localhost.pem --key localhost-key.pem
```

Open the printed URL in Chrome's built-in PDF viewer. Wait for **Ready**, which confirms that the document timer can read the hidden reply field. Click **Send** once. The server generates a fresh random value for each `POST /challenge` and returns it as PDF Forms Data Format (FDF). A round trip passes only when the document displays **Received** followed by the value printed for that submission. If the server logs no POST, the submission failed before the response could be tested.

On Linux with Google Chrome Stable 158.0.8127.88, the viewer loaded the PDF and the field control passed. After the click, Chrome logged `DidFormOpen failed: -7`, the endpoint received no POST from the viewer, and the document displayed **No FDF reply after 10 seconds**. A separate curl POST with certificate verification returned HTTP 200 and the expected FDF. Repeating the browser test with the temporary localhost certificate's public key explicitly accepted gave the same submission failure.

Chromium's built-in form submission handler also discards the response body on successful submission. The project reader above provides the guest network interface. [Chromium form response handler](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/pdf/pdf_view_web_plugin.cc#1410)

## Credits

This project was made by [@ading2210](https://github.com/ading2210/).

The RISC-V emulator is forked from [TinyEMU](https://bellard.org/tinyemu/), which was written by [Fabrice Bellard](https://bellard.org/).

## License

This repository is licensed under the GNU GPL v3.

```
ading2210/linuxpdf - Linux running inside a PDF file
Copyright (C) 2025 ading2210

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
```
