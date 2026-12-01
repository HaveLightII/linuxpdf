var linuxpdfDoc = this;
var linuxpdfVM, linuxpdfTimer;
var linuxpdfRows = [""], linuxpdfColumn = 0, linuxpdfEscape = "";
var linuxpdfDirty = true, linuxpdfLastDraw = 0;
var linuxpdfLastTerminal = 0;
function linuxpdfCommandField(page) {
    return linuxpdfDoc.getField(page === 1 ? "wideCommand" : "command");
}
function linuxpdfView(page, from) {
    if (from < 2) linuxpdfLastTerminal = from;
    var draft = linuxpdfDoc.getField(linuxpdfLastTerminal === 1 ? "wideCommand" : "command").valueAsString;
    linuxpdfDoc.pageNum = page;
    if (page < 2) {
        linuxpdfCommandField(page).value = draft;
        linuxpdfLastTerminal = page;
        linuxpdfDirty = true;
    }
}
var linuxpdfKeys = new TerminalKeys(linuxpdfInput, function(ctrl, alt) {
    linuxpdfDoc.getField("modifiers").value = [ctrl && "Ctrl", alt && "Alt"].filter(Boolean).join("+");
});

function linuxpdfExtraKey(key) {
    if (!linuxpdfVM) return;
    linuxpdfKeys.press(key);
    linuxpdfCommandField().setFocus();
}

function linuxpdfOutput(byte) {
    var ch = String.fromCharCode(byte);
    if (linuxpdfEscape) {
        linuxpdfEscape += ch;
        if (linuxpdfEscape === "\x1b[") return;
        if (byte >= 64 && byte <= 126 || linuxpdfEscape.length > 32) {
            if (linuxpdfEscape === "\x1b[6n") linuxpdfInput("\x1b[" + Math.min(21, linuxpdfRows.length) + ";" + (linuxpdfColumn + 1) + "R");
            if (linuxpdfEscape === "\x1b[K") {
                var last = linuxpdfRows.length - 1;
                linuxpdfRows[last] = linuxpdfRows[last].slice(0, linuxpdfColumn);
            }
            linuxpdfEscape = "";
        }
        return;
    }
    if (byte === 27) { linuxpdfEscape = ch; return; }
    if (byte === 13) linuxpdfColumn = 0;
    else if (byte === 10) {
        linuxpdfRows.push("");
        if (linuxpdfRows.length > 27) linuxpdfRows.shift();
        linuxpdfColumn = 0;
    } else if (byte === 8) linuxpdfColumn = Math.max(0, linuxpdfColumn - 1);
    else if (byte === 9) linuxpdfColumn += 8 - linuxpdfColumn % 8;
    else if (byte >= 32) {
        if (linuxpdfColumn >= 80) linuxpdfOutput(10);
        var row = linuxpdfRows.length - 1;
        var text = linuxpdfRows[row];
        linuxpdfRows[row] = text.padEnd(linuxpdfColumn, " ").slice(0, linuxpdfColumn) + ch + text.slice(linuxpdfColumn + 1);
        linuxpdfColumn++;
    }
    linuxpdfDirty = true;
}

function linuxpdfInput(text) {
    if (!linuxpdfVM) return;
    var bytes = unescape(encodeURIComponent(text));
    for (var i = 0; i < bytes.length; i++) linuxpdfVM.bus.send("serial0-input", bytes.charCodeAt(i));
}

function linuxpdfSend(page) {
    if (!linuxpdfVM) return;
    var field = linuxpdfCommandField(page);
    linuxpdfSubmit(field.valueAsString);
    field.value = "";
}

function linuxpdfSubmit(text) {
    linuxpdfInput(text.replace(/\r\n|\n/g, "\r") + "\r");
}

function linuxpdfReplaceDraft(text, page) {
    // PDFium continues its native edit after an AcroForm keystroke action.
    // Commit the draft and refresh the editor so the consumed key stays out.
    var field = linuxpdfCommandField(page);
    linuxpdfDoc.getField(page === 1 ? "wideSend" : "send").setFocus();
    if (field.valueAsString === text) field.value = text + " ";
    field.value = text;
    field.setFocus();
}

function linuxpdfCommandKey(key, page) {
    if (key.willCommit || !linuxpdfVM) return;
    var modified = linuxpdfKeys.ctrl || linuxpdfKeys.alt;
    if (modified && key.change.length === 1 && !/[\r\n]/.test(key.change)) {
        linuxpdfKeys.stroke(key.change);
        key.rc = false;
        linuxpdfReplaceDraft(key.value, page);
        return;
    }
    // PDFium reports Return as an empty change at the caret. Backspace and
    // Delete report a range to remove, including at the ends of the field.
    var atCaret = key.change === "" && key.selStart === key.selEnd && key.keyDown && !key.fieldFull;
    if (!atCaret && key.change !== "\r" && key.change !== "\n") return;
    if (key.shift) {
        key.change = "\r";
        return;
    }
    if (modified) {
        linuxpdfKeys.press("Enter");
        key.rc = false;
        linuxpdfReplaceDraft(key.value, page);
        return;
    }
    linuxpdfSubmit(key.value);
    key.rc = false;
    linuxpdfReplaceDraft("", page);
}

function linuxpdfInterrupt() { linuxpdfInput("\x03"); }

function linuxpdfTick() {
    try {
        var end = Date.now() + 35;
        do {
            linuxpdfVM.cpu.main_run();
            if (linuxpdfVM.cpu.in_hlt) break;
        } while (Date.now() < end);
        if (linuxpdfDirty && Date.now() - linuxpdfLastDraw > 120) {
            for (var display of [["screen", 21], ["wideScreen", 27]]) {
                var screen = linuxpdfRows.slice(-display[1]).join("\r");
                try { screen = decodeURIComponent(escape(screen)); } catch (_) {}
                linuxpdfDoc.getField(display[0]).value = screen;
            }
            linuxpdfDirty = false;
            linuxpdfLastDraw = Date.now();
        }
    } catch (e) {
        app.clearInterval(linuxpdfTimer);
        linuxpdfDoc.getField("screen").value = linuxpdfRows.join("\r") + "\rEmulator stopped: " + e;
    }
}

function linuxpdfBoot() {
    // v86's headless VGA device posts one initial display notification.
    function setTimeout(callback) { callback(); }
    const console = { log() {}, assert(value) { if (!value) throw Error("v86 assertion"); } };
    /* EMULATOR */
    var image = /* GUEST */;
    function bytes(str) {
        if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(str);
        var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        var table = new Uint8Array(128);
        for (var i = 0; i < 64; i++) table[alphabet.charCodeAt(i)] = i;
        var length = (str.length >> 2) * 3 - (str.endsWith("==") ? 2 : str.endsWith("=") ? 1 : 0);
        var result = new Uint8Array(length);
        for (var j = 0, p = 0; j < str.length; j += 4) {
            var v = table[str.charCodeAt(j)] << 18 | table[str.charCodeAt(j+1)] << 12 |
                    table[str.charCodeAt(j+2)] << 6 | table[str.charCodeAt(j+3)];
            result[p++] = v >> 16;
            if (p < length) result[p++] = v >> 8;
            if (p < length) result[p++] = v;
        }
        return result;
    }
    image.header = bytes(image.header);
    for (var segment of image.segments) segment[1] = bytes(segment[1]);
    var disk = new Uint8Array(image.disk.size);
    for (var block of image.disk.blocks) disk.set(bytes(block[1]), block[0]);
    image.disk = disk.buffer;
    linuxpdfVM = bootPC(image, bytes(image.initrd), linuxpdfOutput);
    linuxpdfVM.bus.register("serial1-output-byte", linuxpdfSerialOutput);
    linuxpdfRows = ["Booting Linux 6.8.12...", ""];
    linuxpdfTimer = app.setInterval("linuxpdfTick()", 10);
}
try { linuxpdfBoot(); } catch (e) { linuxpdfDoc.getField("screen").value = "Boot failed: " + e; }
