// Single-queue VirtIO 1.0 block device for the two pinned v86 cores. The kernel
// has virtio_blk built in. Sector storage stays outside guest physical memory.
class AlpineSystemDisk {
    constructor(cpu, disk, directBoot) {
        this.cpu = cpu;
        this.disk = disk;
        this.pci = cpu.devices.pci;
        this.pci_id = 13 << 3;
        this.name = "Alpine system disk";
        this.pci_bars = [{ size: 256 }];
        this.pci_space = new Uint8Array(256);
        const pci = new DataView(this.pci_space.buffer);
        const port = 0xe400;
        pci.setUint16(0, 0x1af4, true);
        pci.setUint16(2, 0x1042, true);
        pci.setUint16(4, 5, true);
        pci.setUint16(6, 0x10, true);
        pci.setUint8(8, 1);
        pci.setUint8(11, 1);
        pci.setUint32(16, port | 1, true);
        pci.setUint16(0x2c, 0x1af4, true);
        pci.setUint16(0x2e, 2, true);
        pci.setUint8(0x34, 0x40);
        pci.setUint8(0x3c, 11);
        pci.setUint8(0x3d, 1);
        // Common configuration, queue notification, interrupt status and capacity.
        for (const [at, next, type, offset, length] of [
            [0x40, 0x50, 1, 0, 56], [0x50, 0x64, 2, 0x40, 4],
            [0x64, 0x74, 3, 0x50, 1], [0x74, 0, 4, 0x60, 8],
        ]) {
            this.pci_space.set([9, next, type === 2 ? 20 : 16, type, 0], at);
            pci.setUint32(at + 8, offset, true);
            pci.setUint32(at + 12, length, true);
        }
        this.regs = new DataView(new ArrayBuffer(256));
        this.reset();
        for (let i = 0; i < 0x68; i++) {
            cpu.io.register_read(port + i, this, () => this.read(i, 8), () => this.read(i, 16), () => this.read(i, 32));
            cpu.io.register_write(port + i, this, v => this.write(i, 8, v), v => this.write(i, 16, v), v => this.write(i, 32, v));
        }
        this.pci.register_device(this);
        // With no SeaBIOS the PIIX route for slot 13 INTA (PIRQA) needs setting.
        if (directBoot) this.pci.isa_bridge_space8[0x60] = 11;
    }

    reset() {
        new Uint8Array(this.regs.buffer).fill(0);
        this.regs.setUint16(16, 0xffff, true); // no MSI-X
        this.regs.setUint16(18, 1, true);
        this.regs.setUint16(24, 128, true);
        this.regs.setUint16(26, 0xffff, true);
        this.regs.setUint32(0x60, this.disk.length / 512, true);
        this.lastAvail = 0;
        this.used = 0;
    }

    read(offset, bits) {
        if (offset === 4) {
            const bank = this.regs.getUint32(0, true);
            return bank === 1 ? 1 : bank === 0 ? (1 << 9) : 0; // VERSION_1, BLK_F_FLUSH
        }
        if (offset === 24 && this.regs.getUint16(22, true) !== 0) return 0;
        const value = this.regs["getUint" + bits](offset, true);
        if (offset === 0x50) {
            this.regs.setUint8(0x50, 0);
            this.pci.lower_irq(this.pci_id);
        }
        return value;
    }

    write(offset, bits, value) {
        if (offset === 0x40) {
            if (value === 0 && this.regs.getUint16(28, true) === 1 && (this.regs.getUint8(20) & 4)) this.processQueue();
        } else if (offset === 20 && !value) {
            this.reset();
            this.pci.lower_irq(this.pci_id);
        } else if ([0, 8, 12, 20, 22, 24, 28, 32, 36, 40, 44, 48, 52].includes(offset)) {
            this.regs["setUint" + bits](offset, value, true);
        }
    }

    processQueue() {
        const bytes = this.cpu.mem8;
        const mem = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const size = this.regs.getUint16(24, true);
        const desc = this.regs.getUint32(32, true);
        const avail = this.regs.getUint32(40, true);
        const used = this.regs.getUint32(48, true);
        if (!size || size > 128 || (size & (size - 1)) || this.regs.getUint32(36, true) ||
            this.regs.getUint32(44, true) || this.regs.getUint32(52, true) ||
            desc + 16 * size > bytes.length || avail + 4 + 2 * size > bytes.length || used + 4 + 8 * size > bytes.length) return;
        const count = (mem.getUint16(avail + 2, true) - this.lastAvail) & 65535;
        if (!count || count > size) return;
        for (let i = 0; i < count; i++) {
            const head = mem.getUint16(avail + 4 + 2 * (this.lastAvail % size), true);
            const written = this.request(mem, bytes, desc, size, head);
            const entry = used + 4 + 8 * (this.used % size);
            mem.setUint32(entry, head, true);
            mem.setUint32(entry + 4, written, true);
            this.lastAvail = (this.lastAvail + 1) & 65535;
            this.used = (this.used + 1) & 65535;
        }
        mem.setUint16(used + 2, this.used, true);
        if (!(mem.getUint16(avail, true) & 1)) {
            this.regs.setUint8(0x50, 1);
            this.pci.raise_irq(this.pci_id);
        }
    }

    request(mem, bytes, table, size, index) {
        const parts = [];
        for (;;) {
            if (index >= size || parts.length >= size) return 0;
            const at = table + 16 * index;
            const addr = mem.getUint32(at, true);
            const len = mem.getUint32(at + 8, true);
            const flags = mem.getUint16(at + 12, true);
            if (mem.getUint32(at + 4, true) || addr + len > bytes.length || flags & ~3) return 0;
            parts.push({ addr, len, writable: !!(flags & 2) });
            if (!(flags & 1)) break;
            index = mem.getUint16(at + 14, true);
        }
        const header = parts.shift();
        const status = parts.pop();
        if (header.writable || header.len < 16 || !status || !status.writable || !status.len) return 0;
        const type = mem.getUint32(header.addr, true);
        let offset = mem.getUint32(header.addr + 8, true) * 512;
        const length = parts.reduce((n, part) => n + part.len, 0);
        let result = 2; // unsupported operation
        if (type === 0 || type === 1) {
            result = 1; // I/O error
            if (!mem.getUint32(header.addr + 12, true) && length % 512 === 0 &&
                offset + length <= this.disk.length && parts.every(part => part.writable === (type === 0))) {
                for (const part of parts) {
                    if (type === 0) bytes.set(this.disk.subarray(offset, offset + part.len), part.addr);
                    else this.disk.set(bytes.subarray(part.addr, part.addr + part.len), offset);
                    offset += part.len;
                }
                result = 0;
            }
        } else if (type === 4 && !parts.length) result = 0;
        bytes[status.addr] = result;
        return (type === 0 && !result ? length : 0) + 1;
    }
}
