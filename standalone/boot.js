// Enter the kernel's 32-bit protected-mode boot entry using the Linux/x86
// boot protocol. All addresses below are guest physical addresses.
function bootPC(kernel, initrd, serialOutput) {
    const memorySize = kernel.memoryMiB * 1024 * 1024;
    const [bus, devices] = Bus.create();
    const cpu = new CPU(devices);
    bus.register("serial0-output-byte", serialOutput);
    cpu.init({ memory_size: memorySize, vga_memory_size: 1 << 20, load_devices: true,
        uart1: true }, devices);
    new AlpineSystemDisk(cpu, new Uint8Array(kernel.disk), true);

    const params = 0x90000;
    const cmdline = 0x20000;
    const gdt = 0x10000;
    const load = 0x100000;
    const ramdisk = (memorySize - initrd.length) & ~0xFFF;

    const mem = new DataView(cpu.mem8.buffer);
    for (const [address, data] of kernel.segments) cpu.mem8.set(data, address);
    cpu.mem8.set(initrd, ramdisk);
    cpu.mem8.set(kernel.header, params + 0x1F1);
    cpu.mem8[params + 0x210] = 0xFF;
    mem.setUint32(params + 0x218, ramdisk, true);
    mem.setUint32(params + 0x21C, initrd.length, true);
    mem.setUint32(params + 0x228, cmdline, true);
    const args = "console=ttyS0 earlyprintk=serial,ttyS0 rdinit=/init loglevel=6 lpj=1000000 acpi=off";
    for (let i = 0; i < args.length; i++) cpu.mem8[cmdline + i] = args.charCodeAt(i);

    // e820 RAM below the VGA aperture and above the first MiB.
    cpu.mem8[params + 0x1E8] = 2;
    for (const [i, address, size] of [[0, 0, 0x9FC00], [1, load, memorySize - load]]) {
        const p = params + 0x2D0 + i * 20;
        mem.setUint32(p, address, true);
        mem.setUint32(p + 8, size, true);
        mem.setUint32(p + 16, 1, true);
    }
    cpu.gdtr_offset = gdt;
    cpu.gdtr_size = 31;
    for (const [selector, attributes] of [[0x10, 0xCF9B00], [0x18, 0xCF9300]]) {
        mem.setUint32(gdt + selector, 0xFFFF, true);
        mem.setUint32(gdt + selector + 4, attributes, true);
    }
    cpu.cr[0] = 1;
    cpu.protected_mode = true;
    cpu.flags = flags_default;
    cpu.update_cs_size(true);
    cpu.stack_size_32 = true;
    for (let i = 0; i < 6; i++) {
        cpu.sreg[i] = i === reg_cs ? 0x10 : 0x18;
        cpu.segment_offsets[i] = 0;
        cpu.segment_limits[i] = 0xFFFFFFFF;
    }
    cpu.reg32[reg_esi] = params;
    cpu.instruction_pointer = kernel.entry;
    return {cpu, bus};
}
