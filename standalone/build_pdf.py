"""Build a self-contained Alpine x86 PDF for Chromium's PDFium viewer."""
import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import tarfile
import tempfile
import zlib

from pdfrw import PdfArray, PdfDict, PdfName, PdfObject, PdfString, PdfWriter

from gen_pdf import create_button, create_field, create_page, create_text
from reader.build_image import attachment, download, guest_images, initramfs, release_info, system_disk

HERE = Path(__file__).parent
REV = "e3a2ad90b12f1a3916d75aa69485be1697171100"


def emulator():
    bundle = download("v86-js.tar.gz", f"https://codeload.github.com/copy/v86/tar.gz/{REV}",
                      "fcf97e37b61f36a7f230a62cc485d9f668ba0c0b7a0dfa0d20f2402fc94c148e")
    with tarfile.open(bundle) as archive:
        def source(name):
            return archive.extractfile(f"v86-{REV}/{name}").read().decode()

        makefile = source("Makefile").replace("\\\n", " ")
        files = re.search(r"^CORE_FILES=(.+)$", makefile, re.MULTILINE)[1].split()
        code = "\n".join(source("src/" + name) for name in files)
        # Match the upstream production configuration. Expose the implemented
        # FXSR context switch support so Linux preserves XMM state across tasks.
        code = code.replace("var DEBUG = true;", "var DEBUG = false;")
        code = code.replace("1 << 23 | 1 << 30; // popcnt, rdrand",
                            "1 << 23; // PDFium exposes no entropy source for RDRAND")
        code = code.replace("0 << 24 | 0 << 25", "1 << 24 | 0 << 25")
        # PDF timers can skip multiple PIT periods while the guest is halted.
        # Generate a fresh IRQ0 edge on rollover even if the last poll also
        # saw a rollover. Otherwise an idle guest can miss its wakeup.
        code = code.replace("this.cpu.device_raise_irq(0);",
                            "this.cpu.device_lower_irq(0); this.cpu.device_raise_irq(0);")
        return "/*\n" + source("LICENSE") + "\n*/\n" + code


def encoded(data):
    return base64.b64encode(data).decode("ascii")


def unpack_kernel(image):
    # The pinned bzImage contains a gzip-compressed i386 ELF. Do the firmware
    # loader's decompression at build time to save interpreted guest CPU time.
    setup = ((image[0x1F1] or 4) + 1) * 512
    offset, size = struct.unpack_from("<II", image, 0x248)
    elf = bytearray(gzip.decompress(image[setup + offset:setup + offset + size]))
    if elf[:6] != b"\x7fELF\x01\x01" or struct.unpack_from("<H", elf, 18)[0] != 3:
        raise ValueError("Expected a 32-bit x86 Linux kernel")
    # This kernel links a second, compressed Buildroot filesystem in .init.data.
    # Linux unpacks it before the external initrd. Omit it so the guest gets
    # exactly the Alpine tree and never interprets that extra gzip workload.
    # usr/initramfs_data.S puts __initramfs_size just after the aligned archive.
    start, length = 0x783E40, 6261511
    size_offset = (start + length + 3) & ~3
    if (hashlib.sha256(elf[start:start + length]).hexdigest() !=
            "dc0c4babbb212e38aacb27cf3a0fd2548703ba1d68710dee19f618bcbbe93740" or
            struct.unpack_from("<I", elf, size_offset)[0] != length):
        raise ValueError("Unexpected built-in initramfs layout in pinned x86 kernel")
    elf[start:size_offset + 4] = bytes(size_offset + 4 - start)

    entry, phoff = struct.unpack_from("<II", elf, 24)
    stride, count = struct.unpack_from("<HH", elf, 42)
    segments = []
    for index in range(count):
        kind, offset, _, address, length = struct.unpack_from("<5I", elf, phoff + stride * index)
        if kind == 1:
            segments.append([address, encoded(elf[offset:offset + length])])
    return dict(entry=entry, segments=segments, header=encoded(image[0x1F1:0x202 + image[0x201]]))


def action(code):
    stream = PdfDict(Filter=PdfName.FlateDecode,
                     stream=zlib.compress(code.encode("ascii"), 9).decode("latin1"))
    return PdfDict(S=PdfName.JavaScript, JS=stream)


def make_pdf(script, path):
    page = create_page(600, 510)
    wide = create_page(600, 475)
    exchange = create_page(600, 420)
    pages = [page, wide, exchange]
    for sheet in pages:
        sheet.Annots = PdfArray()

    def field(name, rect, value="", flags=0, size=10, sheet=page):
        widget = create_field(name, *rect, value)
        widget.Ff = flags
        widget.DA = PdfString.encode(f"/F1 {size} Tf 0 g")
        widget.indirect = True
        sheet.Annots.append(widget)
        return widget

    def button(sheet, name, rect, label, code):
        widget = create_button(name, *rect, PdfString.encode(label))
        widget.AA.U = action(code)
        widget.indirect = True
        sheet.Annots.append(widget)

    field("screen", (18, 149, 564, 312), "Opening Alpine x86...", 4097, 11)
    command = field("command", (18, 31, 446, 37), flags=4096, size=12)
    command.MK = PdfDict(BG=PdfArray([0.94]))
    command.AA = PdfDict(K=action("linuxpdfCommandKey(event)"))
    field("modifiers", (340, 70, 242, 16), flags=1, size=10)
    for name, x, width, label, code in [
        ("send", 471, 53, "Send", "linuxpdfSend()"),
        ("interrupt", 530, 52, "Ctrl-C", "linuxpdfInterrupt()"),
    ]:
        button(page, name, (x, 34, width, 23), label, code)
    rows = json.loads((HERE.parent / "reader/extra-keys.json").read_text())
    for row, keys in enumerate(rows):
        for col, key in enumerate(keys):
            button(page, f"extra_{row}_{col}", (18 + col * 81, 121 - row * 25, 78, 21),
                   key, f"linuxpdfExtraKey({json.dumps(key)})")
    button(page, "expand", (367, 475, 101, 23), "Expand terminal", "linuxpdfView(1,0)")
    button(page, "files", (474, 475, 108, 23), "File exchange", "linuxpdfView(2,0)")
    page.Contents = PdfDict(stream="\n".join([
        create_text(18, 481, 19, "Alpine Linux / x86"),
        create_text(18, 74, 9, "Command"),
        create_text(18, 16, 9, "Enter to send. Shift+Enter for a new line. Reloading starts a fresh session."),
    ]))
    field("wideScreen", (10, 54, 580, 380), "Opening Alpine x86...", 4097, 11, wide)
    large_command = field("wideCommand", (10, 10, 470, 32), flags=4096, size=12, sheet=wide)
    large_command.MK = command.MK
    large_command.AA = PdfDict(K=action("linuxpdfCommandKey(event,1)"))
    button(wide, "wideSend", (486, 11, 49, 25), "Send", "linuxpdfSend(1)")
    button(wide, "wideInterrupt", (539, 11, 51, 25), "Ctrl-C", "linuxpdfInterrupt()")
    button(wide, "wideBack", (408, 443, 72, 23), "Controls", "linuxpdfView(0,1)")
    button(wide, "wideFiles", (486, 443, 104, 23), "File exchange", "linuxpdfView(2,1)")
    wide.Contents = PdfDict(stream=create_text(10, 449, 13, "Alpine terminal") +
                            create_text(144, 449, 8, "Window full screen: F11 or Ctrl+Cmd+F on Mac") +
                            create_text(10, 45, 8, "Command - click to type"))

    button(exchange, "fileBack", (482, 380, 100, 24), "Back to terminal", "linuxpdfView(linuxpdfLastTerminal,2)")
    packet = field("packet", (18, 171, 564, 94), flags=4096, size=10, sheet=exchange)
    packet.MK = command.MK
    name = field("filename", (18, 74, 437, 26), size=12, sheet=exchange)
    name.MK = command.MK
    button(exchange, "import", (482, 139, 100, 24), "Import", "linuxpdfTransfer('PUT')")
    button(exchange, "export", (482, 75, 100, 24), "Export", "linuxpdfTransfer('GET')")
    field("fileStatus", (18, 18, 564, 40), "Waiting for Alpine...", 4097, 10, exchange)
    exchange.Contents = PdfDict(stream="\n".join([
        create_text(18, 387, 18, "File exchange"),
        create_text(18, 345, 11, "Guest directory: /mnt/exchange"),
        create_text(18, 318, 10, "Open file-exchange.html next to this PDF to choose or save a file."),
        create_text(18, 302, 10, "Upload: paste its transfer code below and click Import."),
        create_text(18, 286, 10, "Download: enter a guest filename, click Export, then copy the code."),
        create_text(18, 270, 9, "Transfer code"), create_text(18, 106, 9, "Guest filename"),
    ]))
    writer = PdfWriter()
    for sheet in pages:
        writer.addpage(sheet)
    writer.trailer.Info = release_info()
    writer.trailer.Root.OpenAction = action(script)
    writer.trailer.Root.AcroForm = PdfDict(Fields=PdfArray(w for sheet in pages for w in sheet.Annots), DR=page.Resources,
        DA=PdfString.encode("/F1 10 Tf 0 g"), NeedAppearances=PdfObject("true"))
    helper = exchange_helper()
    writer.trailer.Root.Names = PdfDict(EmbeddedFiles=PdfDict(Names=PdfArray([
        PdfString.encode("file-exchange.html"), attachment("file-exchange.html", helper.encode())])))
    writer.write(str(path))


def exchange_helper():
    return (HERE / "file-exchange.html").read_text().replace("/* FILE PACKET */", (HERE / "file-packet.js").read_text())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--memory-mib", type=int, choices=(128, 192, 256, 384, 512), default=256)
    options = parser.parse_args()
    kernel, rootfs = guest_images()
    image = unpack_kernel(kernel.read_bytes())
    image["memoryMiB"] = options.memory_mib
    image["disk"] = system_disk()
    # Supply ttyS0 for the kernel's first open of /dev/console. PID 1 then
    # mounts devtmpfs, which supplies the normal set of Linux device nodes.
    image["initrd"] = encoded(initramfs(rootfs, HERE / "init", compressed=False, console_device=(4, 64),
                                       exchange=HERE / "exchange-guest"))
    code = emulator() + "\n" + (HERE / "xmm.js").read_text() + "\n" + (HERE / "boot.js").read_text()
    terminal = (HERE / "terminal.js").read_text().replace("/* EMULATOR */", code).replace(
        "/* GUEST */", json.dumps(image, separators=(",", ":")))
    script = "\n".join([(HERE.parent / "reader/terminal-keys.js").read_text(),
                        (HERE.parent / "reader/system-disk.js").read_text(), (HERE / "file-packet.js").read_text(),
                        (HERE / "exchange.js").read_text(), terminal])
    target = Path("out/ish-x86-standalone.pdf")
    target.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        draft = Path(tmp) / target.name
        make_pdf(script, draft)
        os.replace(draft, target)
        helper = Path(tmp) / "file-exchange.html"
        helper.write_text(exchange_helper())
        os.replace(helper, target.parent / helper.name)
    print(target)


if __name__ == "__main__":
    main()
