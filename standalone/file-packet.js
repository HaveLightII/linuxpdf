// The offline helper and PDF exchange only this printable representation.
function exchangeName(name) {
    if (!name || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name) ||
            unescape(encodeURIComponent(name)).length > 255) throw Error("Enter a single valid filename.");
    return name;
}
function parsePacket(text) {
    const parts = text.trim().split(":");
    if (parts.length !== 4 || parts[0] !== "LPF1" || !/^\d+$/.test(parts[2])) throw Error("Invalid transfer code.");
    const name = exchangeName(decodeURIComponent(parts[1]));
    const size = Number(parts[2]);
    const data = parts[3].replace(/\s/g, "");
    if (!Number.isSafeInteger(size) || data.length !== 4 * Math.ceil(size / 3) ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || Uint8Array.fromBase64(data).length !== size) {
        throw Error("Incomplete transfer code.");
    }
    return {name, size, data};
}
function filePacket(name, size, data) {
    return "LPF1:" + encodeURIComponent(exchangeName(name)) + ":" + size + ":" + data;
}
