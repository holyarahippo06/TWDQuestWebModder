// Pure TypeScript ELF64 AArch64 DT_NEEDED injector (no section headers required)

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_NOTE = 4;
const PF_W = 2;
const PF_R = 4;

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;

function alignUp(val: number, align: number): number {
  return Math.ceil(val / align) * align;
}

export function addDtNeeded(soBytes: Uint8Array, libName: string): Uint8Array {
  const dv = new DataView(soBytes.buffer, soBytes.byteOffset, soBytes.byteLength);

  // Verify ELF64 LE AArch64
  if (
    soBytes[0] !== 0x7f || soBytes[1] !== 0x45 || soBytes[2] !== 0x4c || soBytes[3] !== 0x46 ||
    soBytes[4] !== 2 || soBytes[5] !== 1
  ) {
    throw new Error("Not a 64-bit little-endian ELF");
  }

  const ePhoff = Number(dv.getBigUint64(32, true));
  const ePhentsize = dv.getUint16(54, true);
  const ePhnum = dv.getUint16(56, true);

  let dynPhIdx = -1;
  let notePhIdx = -1;
  let dynOff = 0;
  let dynFilesz = 0;
  let maxLoadEnd = 0;
  let maxAlign = 0x10000;

  const loads: { off: number; vaddr: number; filesz: number }[] = [];

  for (let i = 0; i < ePhnum; i++) {
    const off = ePhoff + i * ePhentsize;
    const pType = dv.getUint32(off, true);
    const pOffset = Number(dv.getBigUint64(off + 8, true));
    const pVaddr = Number(dv.getBigUint64(off + 16, true));
    const pFilesz = Number(dv.getBigUint64(off + 32, true));
    const pMemsz = Number(dv.getBigUint64(off + 40, true));
    const pAlign = Number(dv.getBigUint64(off + 48, true));

    if (pType === PT_LOAD) {
      loads.push({ off: pOffset, vaddr: pVaddr, filesz: pFilesz });
      if (pVaddr + pMemsz > maxLoadEnd) maxLoadEnd = pVaddr + pMemsz;
      if (pAlign > maxAlign) maxAlign = pAlign;
    } else if (pType === PT_DYNAMIC) {
      dynPhIdx = i;
      dynOff = pOffset;
      dynFilesz = pFilesz;
    } else if (pType === PT_NOTE && notePhIdx === -1) {
      notePhIdx = i;
    }
  }

  if (dynPhIdx === -1) throw new Error("No PT_DYNAMIC segment found");
  if (notePhIdx === -1) throw new Error("No PT_NOTE segment available to repurpose as PT_LOAD");

  const vaddrToOff = (va: number): number => {
    for (const l of loads) {
      if (va >= l.vaddr && va < l.vaddr + l.filesz) {
        return l.off + (va - l.vaddr);
      }
    }
    throw new Error(`Could not map vaddr 0x${va.toString(16)} to file offset`);
  };

  // Read existing DYNAMIC entries
  const dynEntries: { tag: bigint; val: bigint }[] = [];
  let strtabVaddr = 0;
  let strtabSize = 0;

  for (let pos = dynOff; pos < dynOff + dynFilesz; pos += 16) {
    const tag = dv.getBigInt64(pos, true);
    const val = dv.getBigUint64(pos + 8, true);
    if (tag === BigInt(DT_NULL)) break;
    if (tag === BigInt(DT_STRTAB)) strtabVaddr = Number(val);
    if (tag === BigInt(DT_STRSZ)) strtabSize = Number(val);
    dynEntries.push({ tag, val });
  }

  if (!strtabVaddr || !strtabSize) throw new Error("Missing DT_STRTAB / DT_STRSZ");
  const strtabOff = vaddrToOff(strtabVaddr);
  const origStrtab = soBytes.subarray(strtabOff, strtabOff + strtabSize);

  // Helper to read NUL-terminated string from origStrtab
  const readStr = (idx: number): string => {
    let end = idx;
    while (end < origStrtab.length && origStrtab[end] !== 0) end++;
    return new TextDecoder().decode(origStrtab.subarray(idx, end));
  };

  // Check if already injected
  for (const e of dynEntries) {
    if (e.tag === BigInt(DT_NEEDED) && readStr(Number(e.val)) === libName) {
      return soBytes;
    }
  }

  const libBytes = new TextEncoder().encode(libName + "\0");
  const newStrSize = strtabSize + libBytes.length;
  const newDynRelOff = alignUp(newStrSize, 8);

  // Prepend new DT_NEEDED (or append) + copy existing entries + DT_NULL
  const newDynEntries = [
    ...dynEntries.map((e) => {
      if (e.tag === BigInt(DT_STRTAB)) return { tag: e.tag, val: BigInt(0) }; // patched below
      if (e.tag === BigInt(DT_STRSZ)) return { tag: e.tag, val: BigInt(newStrSize) };
      return e;
    }),
    { tag: BigInt(DT_NEEDED), val: BigInt(strtabSize) },
    { tag: BigInt(DT_NULL), val: BigInt(0) },
  ];
  const newDynSize = newDynEntries.length * 16;

  const newFileOff = alignUp(soBytes.length, maxAlign);
  const newVaddr = alignUp(maxLoadEnd, maxAlign);
  const totalPayload = newDynRelOff + newDynSize;

  // Patch DT_STRTAB to point to newVaddr
  for (const e of newDynEntries) {
    if (e.tag === BigInt(DT_STRTAB)) e.val = BigInt(newVaddr);
  }

  const out = new Uint8Array(newFileOff + totalPayload);
  out.set(soBytes, 0);
  const outDv = new DataView(out.buffer);

  // Write new .dynstr
  out.set(origStrtab, newFileOff);
  out.set(libBytes, newFileOff + strtabSize);

  // Write new DYNAMIC table
  const dynNewFileOff = newFileOff + newDynRelOff;
  const dynNewVaddr = newVaddr + newDynRelOff;
  for (let i = 0; i < newDynEntries.length; i++) {
    outDv.setBigInt64(dynNewFileOff + i * 16, newDynEntries[i].tag, true);
    outDv.setBigUint64(dynNewFileOff + i * 16 + 8, newDynEntries[i].val, true);
  }

  // Update PT_DYNAMIC program header
  const dynPhOff = ePhoff + dynPhIdx * ePhentsize;
  outDv.setBigUint64(dynPhOff + 8, BigInt(dynNewFileOff), true);
  outDv.setBigUint64(dynPhOff + 16, BigInt(dynNewVaddr), true);
  outDv.setBigUint64(dynPhOff + 24, BigInt(dynNewVaddr), true);
  outDv.setBigUint64(dynPhOff + 32, BigInt(newDynSize), true);
  outDv.setBigUint64(dynPhOff + 40, BigInt(newDynSize), true);

  // Repurpose PT_NOTE as PT_LOAD (RW)
  const notePhOff = ePhoff + notePhIdx * ePhentsize;
  outDv.setUint32(notePhOff, PT_LOAD, true);
  outDv.setUint32(notePhOff + 4, PF_R | PF_W, true);
  outDv.setBigUint64(notePhOff + 8, BigInt(newFileOff), true);
  outDv.setBigUint64(notePhOff + 16, BigInt(newVaddr), true);
  outDv.setBigUint64(notePhOff + 24, BigInt(newVaddr), true);
  outDv.setBigUint64(notePhOff + 32, BigInt(totalPayload), true);
  outDv.setBigUint64(notePhOff + 40, BigInt(totalPayload), true);
  outDv.setBigUint64(notePhOff + 48, BigInt(maxAlign), true);


  // Also sync SHT_DYNAMIC section header (if present) so Bionic linker64 matches PT_DYNAMIC
  const eShoff = Number(outDv.getBigUint64(40, true));
  const eShentsize = outDv.getUint16(58, true);
  const eShnum = outDv.getUint16(60, true);
  if (eShoff > 0 && eShentsize >= 64 && eShoff + eShnum * eShentsize <= out.length) {
    for (let i = 0; i < eShnum; i++) {
      const shOff = eShoff + i * eShentsize;
      if (outDv.getUint32(shOff + 4, true) === 6) { // SHT_DYNAMIC
        outDv.setBigUint64(shOff + 16, BigInt(dynNewVaddr), true);
        outDv.setBigUint64(shOff + 24, BigInt(dynNewFileOff), true);
        outDv.setBigUint64(shOff + 32, BigInt(newDynSize), true);
        const linkIdx = outDv.getUint32(shOff + 40, true);
        if (linkIdx > 0 && linkIdx < eShnum) {
          const strShOff = eShoff + linkIdx * eShentsize;
          outDv.setBigUint64(strShOff + 16, BigInt(newVaddr), true);
          outDv.setBigUint64(strShOff + 24, BigInt(newFileOff), true);
          outDv.setBigUint64(strShOff + 32, BigInt(newStrSize), true);
        }
      }
    }
  }

  return out;
}
