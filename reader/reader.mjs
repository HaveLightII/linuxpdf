import { getDocument, GlobalWorkerOptions, AnnotationMode } from "/pdf.mjs";
import { Terminal } from "/xterm.mjs";
import { V86 } from "/libv86.mjs";
import keyRows from "/extra-keys.json" with { type: "json" };

const status = document.querySelector("#status");
function setupFullscreen(terminal, region) {
    const main = document.querySelector("main");
    const button = document.querySelector("#fullscreen");
    const screen = region.querySelector(".xterm-screen");
    const normalSize = terminal.options.fontSize;
    function fit() {
        if (document.fullscreenElement !== main || !screen.offsetWidth || !screen.offsetHeight) return;
        const size = Math.floor(terminal.options.fontSize *
            Math.min(region.clientWidth / screen.offsetWidth, region.clientHeight / screen.offsetHeight));
        terminal.options.fontSize = Math.max(1, size);
    }
    new ResizeObserver(fit).observe(region);
    document.addEventListener("fullscreenchange", () => {
        const full = document.fullscreenElement === main;
        button.textContent = full ? "Exit full screen" : "Full screen";
        button.setAttribute("aria-pressed", full);
        if (full) requestAnimationFrame(fit);
        else terminal.options.fontSize = normalSize;
        terminal.focus();
    });
    button.addEventListener("click", async () => {
        try {
            if (document.fullscreenElement) await document.exitFullscreen();
            else await main.requestFullscreen();
        } catch (error) { status.textContent = error.message; }
    });
    button.disabled = !document.fullscreenEnabled;
}

function setupExchange(emulator, terminal, legacyDocument) {
    const dialog = document.querySelector("#exchange");
    const open = document.querySelector("#files");
    const upload = document.querySelector("#upload");
    const list = document.querySelector("#guest-files");
    const refresh = document.querySelector("#refresh-files");
    const download = document.querySelector("#download");
    const message = document.querySelector("#file-status");
    let mounted = false;
    let busy = false;
    function update() {
        upload.disabled = refresh.disabled = busy || !mounted;
        download.disabled = busy || !mounted || list.selectedIndex < 0;
    }
    function regularFile(name) {
        const fs = emulator.fs9p;
        const { id } = fs.SearchPath("/" + name);
        return id >= 0 && (fs.GetInode(id).mode & 0o170000) === 0o100000;
    }
    function populate(selected = list.value) {
        const names = mounted ? emulator.fs9p.read_dir("/").filter(regularFile).sort() : [];
        list.replaceChildren(...names.map(name => new Option(name, name)));
        if (names.includes(selected)) list.value = selected;
        else if (names.length) list.selectedIndex = 0;
        update();
    }
    open.disabled = false;
    open.addEventListener("click", () => {
        populate();
        message.textContent = mounted ? "" : legacyDocument ?
            "For this older PDF, run: mkdir -p /mnt/exchange && mount -t 9p -o trans=virtio host9p /mnt/exchange" :
            "Waiting for Alpine to mount /mnt/exchange…";
        dialog.showModal();
    });
    dialog.addEventListener("close", () => terminal.focus());
    emulator.add_listener("9p-attach", () => {
        mounted = true;
        message.textContent = "";
        populate();
    });
    list.addEventListener("change", update);
    refresh.addEventListener("click", () => populate());
    upload.addEventListener("change", async () => {
        const file = upload.files[0];
        if (!file || busy) return;
        busy = true;
        update();
        try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            if (!file.name || /[/\x00]/.test(file.name) || [".", ".."].includes(file.name) ||
                    new TextEncoder().encode(file.name).length > 255) throw Error("Invalid Alpine filename.");
            if (emulator.fs9p.read_dir("/").includes(file.name)) throw Error("That name already exists. Rename one of the files first.");
            await emulator.create_file("/" + file.name, bytes);
            // Browser File objects carry no Unix permissions.
            if (bytes[0] === 0x7f && bytes[1] === 69 && bytes[2] === 76 && bytes[3] === 70) {
                const { id } = emulator.fs9p.SearchPath("/" + file.name);
                emulator.fs9p.GetInode(id).mode |= 0o100;
            }
            populate(file.name);
            message.textContent = "Uploaded /mnt/exchange/" + file.name;
        } catch (error) { message.textContent = error.message; }
        finally { upload.value = ""; busy = false; update(); }
    });
    download.addEventListener("click", async () => {
        const name = list.value;
        if (!name || busy) return;
        busy = true;
        update();
        try {
            if (!regularFile(name)) throw Error("The file is no longer available. Refresh the list.");
            const bytes = await emulator.read_file("/" + name);
            const link = document.createElement("a");
            link.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
            link.download = name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 30000);
            message.textContent = "Download started for " + name;
        } catch (error) { message.textContent = error.message || "Could not read file."; }
        finally { busy = false; update(); }
    });
}

async function openDocument() {
    const ram = Number(new URLSearchParams(location.search).get("ram") ?? 256);
    if (![128, 192, 256, 384, 512].includes(ram)) throw Error("Choose 128, 192, 256, 384 or 512 MiB with ?ram=.");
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
    const diskAttachment = attachments["system-disk.json"];
    let systemDisk;
    if (diskAttachment) {
        const layout = JSON.parse(new TextDecoder().decode(diskAttachment.content));
        if (![256 * 1024 * 1024, 512 * 1024 * 1024].includes(layout.size)) throw Error("Unexpected Alpine system disk size.");
        const disk = new Uint8Array(layout.size);
        for (const [offset, block] of layout.blocks) disk.set(Uint8Array.fromBase64(block), offset);
        systemDisk = disk;
    }
    const emulator = new V86({
        wasm_path: "/v86.wasm", bios: asset("seabios.bin"), vga_bios: asset("vgabios.bin"),
        bzimage: asset("bzImage"), initrd: asset("initrd.gz"),
        cmdline: "console=ttyS0 rdinit=/init loglevel=4 random.trust_cpu=on",
        memory_size: ram * 1024 * 1024, disable_keyboard: true, disable_mouse: true,
        filesystem: {},
        net_device: { type: "virtio", relay_url: `ws://${location.host}/ethernet` },
        autostart: false,
    });
    setupFullscreen(terminal, region);
    setupExchange(emulator, terminal, !diskAttachment);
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
    function send(text) { emulator.serial_send_bytes(0, encoder.encode(text)); }
    const form = document.querySelector("#command-form");
    const command = form.querySelector("textarea");
    const submit = form.querySelector("button");
    const toolbar = document.querySelector("#extra-keys");
    const keys = new TerminalKeys(send, (ctrl, alt) => {
        toolbar.querySelector('[data-key="Ctrl"]').setAttribute("aria-pressed", ctrl);
        toolbar.querySelector('[data-key="Alt"]').setAttribute("aria-pressed", alt);
    });
    terminal.onData(text => keys.stroke(text));
    const labels = { Up: "↑", Left: "←", Down: "↓", Right: "→" };
    for (const key of keyRows.flat()) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.key = key;
        button.textContent = labels[key] || key;
        button.setAttribute("aria-label", key);
        if (key === "Ctrl" || key === "Alt") button.setAttribute("aria-pressed", "false");
        button.disabled = true;
        // Keep typing in the same input after a pointer activates a key.
        button.addEventListener("mousedown", event => event.preventDefault());
        button.addEventListener("click", () => {
            keys.press(key);
            if (document.activeElement === button) terminal.focus();
        });
        toolbar.append(button);
    }
    form.addEventListener("submit", event => {
        event.preventDefault();
        if (command.disabled) return;
        send(command.value.replace(/\n/g, "\r") + "\r");
        command.value = "";
        command.focus();
    });
    command.addEventListener("keydown", event => {
        if (event.isComposing || event.keyCode === 229) return;
        if ((keys.ctrl || keys.alt) && event.key.length === 1) {
            event.preventDefault();
            keys.stroke(event.key);
            return;
        }
        if (event.key !== "Enter" || event.shiftKey) return;
        event.preventDefault();
        if (event.repeat) return;
        if (keys.ctrl || keys.alt) keys.press("Enter");
        else form.requestSubmit();
    });
    command.addEventListener("beforeinput", event => {
        if ((keys.ctrl || keys.alt) && event.cancelable && !event.isComposing &&
                event.inputType === "insertText" && event.data?.length === 1) {
            event.preventDefault();
            keys.stroke(event.data);
        }
    });
    emulator.add_listener("emulator-ready", () => {
        if (systemDisk) new AlpineSystemDisk(emulator.v86.cpu, systemDisk, false);
        emulator.run();
        command.disabled = submit.disabled = false;
        for (const button of toolbar.children) button.disabled = false;
        command.focus();
        status.textContent = `Alpine x86 · running · ${ram} MiB`;
    });
    window.addEventListener("pagehide", () => emulator.destroy(), { once: true });
}
openDocument().catch(err => { status.textContent = err.message; });
