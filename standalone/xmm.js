// This v86 revision implements FXSAVE/FXRSTOR and packed moves, but leaves
// 0F 10/11 undefined. Alpine's libcrypto uses MOVUPS even in its startup code.
function xmmMove(cpu, store) {
    cpu.task_switch_test_mmx();
    cpu.read_modrm_byte();
    const prefix = cpu.prefixes & (PREFIX_MASK_REP | PREFIX_MASK_OPSIZE);
    const lanes = prefix === PREFIX_F3 ? 1 : prefix === PREFIX_F2 ? 2 : 4;
    const reg = (cpu.modrm_byte >> 3 & 7) * 4;
    const rm = (cpu.modrm_byte & 7) * 4;
    const xmm = cpu.reg_xmm32s;
    if (cpu.modrm_byte >= 0xC0) {
        xmm.copyWithin(store ? rm : reg, store ? reg : rm, (store ? reg : rm) + lanes);
        return;
    }
    const address = cpu.modrm_resolve(cpu.modrm_byte);
    if (store) {
        if (lanes === 4) cpu.safe_write128(address, xmm[reg], xmm[reg+1], xmm[reg+2], xmm[reg+3]);
        else if (lanes === 2) cpu.safe_write64(address, xmm[reg], xmm[reg+1]);
        else cpu.safe_write32(address, xmm[reg]);
    } else {
        const values = lanes === 4 ? cpu.safe_read128s_unaligned(address) :
                       lanes === 2 ? cpu.safe_read64s(address) : [cpu.safe_read32s(address)];
        xmm.fill(0, reg, reg + 4);
        xmm.set(values, reg);
    }
}
for (const table of [CPU.prototype.table0F_16, CPU.prototype.table0F_32]) {
    table[0x10] = cpu => xmmMove(cpu, false);
    table[0x11] = cpu => xmmMove(cpu, true);
}
