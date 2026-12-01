import { getDocument, GlobalWorkerOptions, AnnotationMode } from "/pdf.mjs";
import { Terminal } from "/xterm.mjs";
import { V86 } from "/libv86.mjs";

const status = document.querySelector("#status");
async function openDocument() {
    GlobalWorkerOptions.workerSrc = "/pdf.worker.mjs";
    const doc = await getDocument({ url: "/guest.pdf", isEvalSupported: false }).promise;
    const page = await doc.getPage(1);
    const widget = (await page.getAnnotations()).find(a => a.fieldName === "linuxpdf.x86.terminal");
    if (!widget) throw Error("This document has no LinuxPDF x86 terminal");
    const viewport = page.getViewport({ scale: 1.25 });
    const canvas = document.querySelector("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE }).promise;
    const region = document.querySelector("#terminal");
    const [left, bottom, right, top] = viewport.convertToViewportRectangle(widget.rect);
    Object.assign(region.style, {
        left: left + "px", top: top + "px", width: (right - left) + "px", height: (bottom - top) + "px",
    });
    const attachments = await doc.getAttachments();
    function asset(name) {
        const data = attachments?.[name]?.content;
        if (!data) throw Error("Missing PDF attachment: " + name);
        return { buffer: data.slice().buffer };
    }
    const terminal = new Terminal({ cols: 80, rows: 24, fontSize: 14, theme: { background: "#141414" } });
    terminal.open(region);
    const emulator = new V86({
        wasm_path: "/v86.wasm", bios: asset("seabios.bin"), vga_bios: asset("vgabios.bin"),
        bzimage: asset("bzImage"), initrd: asset("initrd.gz"),
        cmdline: "console=ttyS0 rdinit=/init loglevel=4 random.trust_cpu=on",
        memory_size: 192 * 1024 * 1024, disable_keyboard: true, disable_mouse: true,
        net_device: { type: "virtio", relay_url: `ws://${location.host}/ethernet` },
        autostart: false,
    });
    let output = [];
    let flushTimer;
    emulator.add_listener("serial0-output-byte", byte => {
        output.push(byte);
        flushTimer ??= setTimeout(() => {
            terminal.write(Uint8Array.from(output));
            output = [];
            flushTimer = undefined;
        }, 10);
    });
    const encoder = new TextEncoder();
    terminal.onData(text => emulator.serial_send_bytes(0, encoder.encode(text)));
    emulator.add_listener("emulator-ready", () => {
        emulator.run();
        terminal.focus();
        status.textContent = "Alpine x86 · running";
    });
    window.addEventListener("pagehide", () => emulator.destroy(), { once: true });
}
openDocument().catch(err => { status.textContent = err.message; });
