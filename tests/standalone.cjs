// Exercise the JavaScript actually embedded in the PDF and its Send action.
// Run from the repository root after ./build.sh ish-x86-standalone.
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const vm = require("node:vm");

const extract = `
from pdfrw import PdfReader
import json, sys, zlib
doc = PdfReader(sys.argv[1]).Root
fields = {field.T.to_unicode(): field for field in doc.AcroForm.Fields}
def source(action):
    return zlib.decompress(action.JS.stream.encode("latin1")).decode("ascii")
assert int(fields["command"].Ff) & 4096
assert sorted(str(f.indirect) for f in doc.AcroForm.Fields) == sorted(str(w.indirect) for p in doc.Pages.Kids for w in p.Annots)
buttons = {f.MK.CA.to_unicode(): source(f.AA.U) for f in fields.values() if str(f.FT) == "/Btn"}
buttons["Send"] = source(fields["send"].AA.U)
buttons["Wide Send"] = source(fields["wideSend"].AA.U)
print(json.dumps([source(doc.OpenAction), source(fields["command"].AA.K), buttons]))
`;
const [boot, keyAction, buttons] = JSON.parse(execFileSync(".venv/bin/python", ["-c", extract,
    process.argv[2] || "out/ish-x86-standalone.pdf"], {maxBuffer: 80 * 1024 * 1024}));
const fields = {screen: {value: ""}, modifiers: {value: ""}, send: {setFocus() {}},
    command: {value: "", get valueAsString() { return this.value; }, setFocus() {}}};
for (const name of ["wideCommand", "wideScreen", "wideSend", "packet", "filename", "fileStatus"]) {
    fields[name] = {value: "", get valueAsString() { return this.value; }, setFocus() {}};
}
let callback;
const viewer = vm.createContext({
    getField: name => fields[name],
    app: {setInterval(code) { callback = new vm.Script(code); return 1; }, clearInterval() { callback = null; }},
});
vm.runInContext(boot, viewer);
const submit = new vm.Script(buttons.Send);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const deadline = Date.now() + 120000;
function waitFor(expected) {
    while (!expected.test(fields.screen.value)) {
        assert.ok(callback && Date.now() < deadline, fields.screen.value);
        callback.runInContext(viewer, {timeout: 10000});
        Atomics.wait(sleepBuffer, 0, 0, 10);
    }
}
waitFor(/linuxpdf:[^\r]*#/);
fields.command.value = "echo wide-input";
vm.runInContext(buttons["Expand terminal"], viewer);
assert.equal(viewer.pageNum, 1);
assert.equal(fields.wideCommand.value, "echo wide-input");
vm.runInContext(buttons["Wide Send"], viewer);
waitFor(/\rwide-input\r/);
assert.match(fields.wideScreen.value, /\rwide-input\r/);
vm.runInContext(buttons.Controls, viewer);
// Submit a two-line draft using the embedded field action. Send no serial data
// until the user accepts the whole draft. Include PDFium's CRLF field value.
function key(change, shift = false) {
    const value = fields.command.value;
    viewer.event = {change, value, shift, keyDown: true, selStart: value.length, selEnd: value.length, rc: true};
    vm.runInContext(keyAction, viewer);
    return viewer.event;
}
fields.command.value = "echo first-shortcut";
assert.equal(key("", true).change, "\r");
fields.command.value += "\r\necho second-shortcut";
assert.equal(key("").rc, false);
assert.equal(fields.command.value, "");
waitFor(/\rsecond-shortcut\r/);
assert.match(fields.screen.value, /\rfirst-shortcut\r/);
const layout = require("../reader/extra-keys.json").flat();
for (const label of layout) assert.ok(buttons[label], label);
// Capture a Ctrl character, Alt character and modified arrow at the serial bus.
const bytes = [];
viewer.capture = byte => bytes.push(byte);
vm.runInContext("var savedInput = linuxpdfKeys.send; linuxpdfKeys.send = text => Array.from(text, ch => capture(ch.charCodeAt(0)))", viewer);
fields.command.value = "pending";
vm.runInContext(buttons.Ctrl, viewer);
assert.equal(key("c").rc, false);
vm.runInContext(buttons.Alt, viewer);
assert.equal(key("b").rc, false);
vm.runInContext(buttons.Ctrl, viewer);
vm.runInContext(buttons.Left, viewer);
assert.equal(fields.command.value, "pending");
assert.equal(fields.modifiers.value, "");
assert.deepEqual(bytes, [3, 27, 98, 27, 91, 49, 59, 53, 68]);
vm.runInContext("linuxpdfKeys.send = savedInput", viewer);
fields.command.value = "cat /etc/alpine-release; apk --print-arch; echo pdf-test > /tmp/check; cat /tmp/check; ping -c1 127.0.0.1";
submit.runInContext(viewer);
waitFor(/1 packets received/);
assert.match(fields.screen.value, /\r3\.23\.8\rx86\rpdf-test\r/);
assert.equal(fields.command.value, "");
fields.command.value = "echo pdf-tcp | nc -l -s 127.0.0.1 -p 8123 & sleep 1; nc -w 2 127.0.0.1 8123 </dev/null";
submit.runInContext(viewer);
waitFor(/\rpdf-tcp\r/);
fields.command.value = "cat /sys/block/vda/size; df -h /; free -m";
submit.runInContext(viewer);
waitFor(/\rSwap:/);
assert.match(fields.screen.value, /\r1048576\r/);
assert.match(fields.screen.value, /\/dev\/vda\s+512\.0M/);
const original = Buffer.from(Array.from({length: 2500}, (_, i) => i % 256));
const filename = "資料 '0'.bin";
const packet = "LPF1:" + encodeURIComponent(filename) + ":" + original.length + ":" + original.toString("base64");
fields.packet.value = packet;
vm.runInContext(buttons.Import, viewer);
function waitStatus(pattern) {
    while (!pattern.test(fields.fileStatus.value)) {
        assert.ok(callback && Date.now() < deadline, fields.fileStatus.value + "\n" + fields.screen.value);
        callback.runInContext(viewer, {timeout: 10000});
        Atomics.wait(sleepBuffer, 0, 0, 10);
    }
}
waitStatus(/Imported/);
fields.command.value = 'cd /mnt/exchange && cp "資料 \'0\'.bin" return.bin && sha256sum return.bin';
submit.runInContext(viewer);
waitFor(new RegExp(require("node:crypto").createHash("sha256").update(original).digest("hex")));
fields.filename.value = "return.bin";
vm.runInContext(buttons.Export, viewer);
waitStatus(/Copy the transfer code/);
assert.deepEqual(Buffer.from(fields.packet.value.split(":")[3], "base64"), original);
// Pass a real musl ELF through the same export/import actions as a host file.
fields.command.value = "cp /usr/bin/getconf /mnt/exchange/getconf && echo elf-ready";
submit.runInContext(viewer);
waitFor(/\relf-ready\r/);
fields.filename.value = "getconf";
vm.runInContext(buttons.Export, viewer);
waitStatus(/Copy the transfer code/);
fields.packet.value = fields.packet.value.replace("LPF1:getconf:", "LPF1:imported:");
vm.runInContext(buttons.Import, viewer);
waitStatus(/Imported/);
fields.command.value = "cd /mnt/exchange && LD_PRELOAD=libstdc++.so.6 ./imported LONG_BIT && ldd /usr/lib/linuxpdf/libstdc++.so.6 && echo runtime-ready";
submit.runInContext(viewer);
waitFor(/\rruntime-ready\r/);
assert.match(fields.screen.value, /\r32\r/);
assert.match(fields.screen.value, /libgcc_s\.so\.1 => \/usr\/lib\/linuxpdf\/libgcc_s\.so\.1/);
console.log("Alpine shell, keyboard, 512 MiB root disk, binary file exchange and loopback networking passed.");
