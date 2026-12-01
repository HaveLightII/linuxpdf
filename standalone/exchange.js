var linuxpdfExchangeReady = false, linuxpdfJob = null, linuxpdfSerialLine = "";

function linuxpdfFileStatus(message) { linuxpdfDoc.getField("fileStatus").value = message; }

function linuxpdfSerialSend(line) {
    for (var i = 0; i < line.length; i++) linuxpdfVM.bus.send("serial1-input", line.charCodeAt(i));
    linuxpdfVM.bus.send("serial1-input", 10);
}

function linuxpdfTransfer(op) {
    if (!linuxpdfExchangeReady) return linuxpdfFileStatus("Waiting for Alpine to boot.");
    if (linuxpdfJob) return linuxpdfFileStatus("Transfer in progress.");
    try {
        var job = op === "PUT" ? parsePacket(linuxpdfDoc.getField("packet").valueAsString)
            : { name: exchangeName(linuxpdfDoc.getField("filename").valueAsString), chunks: [] };
        var encoded = Uint8Array.from(unescape(encodeURIComponent(job.name)), ch => ch.charCodeAt(0)).toBase64();
        job.op = op;
        job.offset = 0;
        linuxpdfJob = job;
        linuxpdfFileStatus(op === "PUT" ? "Importing..." : "Reading Alpine file...");
        linuxpdfSerialSend(op + " " + encoded + (op === "PUT" ? " " + job.size : ""));
    } catch (error) { linuxpdfJob = null; linuxpdfFileStatus(error.message); }
}

function linuxpdfSerialOutput(byte) {
    if (byte === 13) return;
    if (byte !== 10) { linuxpdfSerialLine += String.fromCharCode(byte); return; }
    var line = linuxpdfSerialLine;
    linuxpdfSerialLine = "";
    var job = linuxpdfJob;
    if (line === "READY") {
        linuxpdfExchangeReady = true;
        linuxpdfFileStatus("Ready.");
    } else if (job) {
        if (line.startsWith("ERR ")) {
            linuxpdfJob = null;
            linuxpdfFileStatus(line.slice(4));
        } else if (job.op === "PUT" && line === "NEXT") {
            var chunk = job.data.slice(job.offset, job.offset + 768);
            job.offset += chunk.length;
            linuxpdfSerialSend(chunk || ".");
        } else if (job.op === "PUT" && line === "OK") {
            linuxpdfJob = null;
            linuxpdfDoc.getField("filename").value = job.name;
            linuxpdfFileStatus("Imported /mnt/exchange/" + job.name);
        } else if (job.op === "GET" && line.startsWith("DATA ")) {
            job.size = Number(line.slice(5));
        } else if (job.op === "GET" && line === ".") {
            linuxpdfJob = null;
            var packet = filePacket(job.name, job.size, job.chunks.join(""));
            try {
                parsePacket(packet);
                linuxpdfDoc.getField("packet").value = packet;
                linuxpdfFileStatus("Ready. Copy the transfer code to file-exchange.html.");
            } catch (error) { linuxpdfFileStatus(error.message); }
        } else if (job.op === "GET") job.chunks.push(line);
    }
}
