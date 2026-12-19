// Pure TypeScript binary AndroidManifest.xml (AXML) patcher

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_START_ELEMENT = 0x0102;
const RES_XML_END_ELEMENT = 0x0103;
const UTF8_FLAG = 1 << 8;
const TYPE_STRING = 0x03;
const TYPE_INT_BOOLEAN = 0x12;

function align4(n: number): number {
  return (n + 3) & ~3;
}

function readU8Len(buf: Uint8Array, pos: number): [number, number] {
  const b0 = buf[pos];
  if ((b0 & 0x80) !== 0) {
    return [((b0 & 0x7f) << 8) | buf[pos + 1], 2];
  }
  return [b0, 1];
}

function encodeUtf8PoolEntry(str: string): Uint8Array {
  const utf8 = new TextEncoder().encode(str);
  const len1 = str.length < 0x80 ? [str.length] : [0x80 | (str.length >> 8), str.length & 0xff];
  const len2 = utf8.length < 0x80 ? [utf8.length] : [0x80 | (utf8.length >> 8), utf8.length & 0xff];
  const out = new Uint8Array(len1.length + len2.length + utf8.length + 1);
  out.set(len1, 0);
  out.set(len2, len1.length);
  out.set(utf8, len1.length + len2.length);
  return out;
}

function encodeUtf16PoolEntry(str: string): Uint8Array {
  const out = new Uint8Array(2 + str.length * 2 + 2);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, str.length, true);
  for (let i = 0; i < str.length; i++) {
    dv.setUint16(2 + i * 2, str.charCodeAt(i), true);
  }
  return out;
}

export function patchAndroidManifestAxml(
  axml: Uint8Array,
  permission = "android.permission.MANAGE_EXTERNAL_STORAGE"
): Uint8Array {
  const dv = new DataView(axml.buffer, axml.byteOffset, axml.byteLength);
  if (dv.getUint16(0, true) !== RES_XML_TYPE) {
    throw new Error("Invalid AXML header");
  }

  // Chunk 1 must be StringPool
  const spOff = dv.getUint16(2, true);
  if (dv.getUint16(spOff, true) !== RES_STRING_POOL_TYPE) {
    throw new Error("Expected StringPool chunk");
  }
  const spHdrSize = dv.getUint16(spOff + 2, true);
  const spSize = dv.getUint32(spOff + 4, true);
  const strCount = dv.getUint32(spOff + 8, true);
  const styleCount = dv.getUint32(spOff + 12, true);
  const flags = dv.getUint32(spOff + 16, true);
  const stringsStart = dv.getUint32(spOff + 20, true);
  const stylesStart = dv.getUint32(spOff + 24, true);
  const isUtf8 = (flags & UTF8_FLAG) !== 0;

  // Decode existing strings
  const strings: string[] = [];
  const offsetsBase = spOff + spHdrSize;
  const strDataBase = spOff + stringsStart;
  for (let i = 0; i < strCount; i++) {
    const off = dv.getUint32(offsetsBase + i * 4, true);
    let pos = strDataBase + off;
    if (isUtf8) {
      const [, adv1] = readU8Len(axml, pos); pos += adv1;
      const [byteLen, adv2] = readU8Len(axml, pos); pos += adv2;
      strings.push(new TextDecoder().decode(axml.subarray(pos, pos + byteLen)));
    } else {
      const charLen = dv.getUint16(pos, true); pos += 2;
      let s = "";
      for (let j = 0; j < charLen; j++) s += String.fromCharCode(dv.getUint16(pos + j * 2, true));
      strings.push(s);
    }
  }

  const hasPermAlready = strings.includes(permission);
  let permIdx = strings.indexOf(permission);
  let workingAxml = axml;

  // Append permission string to StringPool if missing
  if (!hasPermAlready) {
    permIdx = strCount;
    const oldStrOffsets = axml.subarray(offsetsBase, offsetsBase + strCount * 4);
    const oldStyleOffsets = styleCount > 0
      ? axml.subarray(offsetsBase + strCount * 4, offsetsBase + (strCount + styleCount) * 4)
      : new Uint8Array(0);

    const oldStrDataEnd = styleCount > 0 ? spOff + stylesStart : spOff + spSize;
    const oldStrData = axml.subarray(strDataBase, oldStrDataEnd);
    const oldStylesData = styleCount > 0 ? axml.subarray(spOff + stylesStart, spOff + spSize) : new Uint8Array(0);

    // Find true end of last string (before padding) or just measure encoded strings
    // Safer: re-encode or append right after last string's actual NUL terminator
    let lastEnd = 0;
    for (let i = 0; i < strCount; i++) {
      const off = dv.getUint32(offsetsBase + i * 4, true);
      let pos = off;
      if (isUtf8) {
        const [, adv1] = readU8Len(oldStrData, pos); pos += adv1;
        const [byteLen, adv2] = readU8Len(oldStrData, pos); pos += adv2;
        pos += byteLen + 1;
      } else {
        const charLen = new DataView(oldStrData.buffer, oldStrData.byteOffset + pos).getUint16(0, true);
        pos += 2 + charLen * 2 + 2;
      }
      if (pos > lastEnd) lastEnd = pos;
    }

    const newEntry = isUtf8 ? encodeUtf8PoolEntry(permission) : encodeUtf16PoolEntry(permission);
    const unpaddedStrLen = lastEnd + newEntry.length;
    const paddedStrLen = align4(unpaddedStrLen);

    const newStringsStart = spHdrSize + (strCount + 1 + styleCount) * 4;
    const newStylesStart = styleCount > 0 ? newStringsStart + paddedStrLen : 0;
    const newSpSize = newStringsStart + paddedStrLen + oldStylesData.length;

    const rest = axml.subarray(spOff + spSize);
    const out = new Uint8Array(spOff + newSpSize + rest.length);
    out.set(axml.subarray(0, spOff), 0);
    const outDv = new DataView(out.buffer);

    outDv.setUint16(spOff, RES_STRING_POOL_TYPE, true);
    outDv.setUint16(spOff + 2, spHdrSize, true);
    outDv.setUint32(spOff + 4, newSpSize, true);
    outDv.setUint32(spOff + 8, strCount + 1, true);
    outDv.setUint32(spOff + 12, styleCount, true);
    outDv.setUint32(spOff + 16, flags, true);
    outDv.setUint32(spOff + 20, newStringsStart, true);
    outDv.setUint32(spOff + 24, newStylesStart, true);

    out.set(oldStrOffsets, spOff + spHdrSize);
    outDv.setUint32(spOff + spHdrSize + strCount * 4, lastEnd, true);
    if (oldStyleOffsets.length) out.set(oldStyleOffsets, spOff + spHdrSize + (strCount + 1) * 4);

    const newStrBase = spOff + newStringsStart;
    out.set(oldStrData.subarray(0, lastEnd), newStrBase);
    out.set(newEntry, newStrBase + lastEnd);
    if (oldStylesData.length) out.set(oldStylesData, spOff + newStylesStart);
    out.set(rest, spOff + newSpSize);
    outDv.setUint32(4, out.length, true);
    workingAxml = out;
  }

  // Now walk XML chunks after StringPool:
  // 1) Flip extractNativeLibs=false -> true if present
  // 2) Find an existing <uses-permission android:name="..."/> and insert our new one right after it
  const wDv = new DataView(workingAxml.buffer, workingAxml.byteOffset, workingAxml.byteLength);
  const newSpSize = wDv.getUint32(spOff + 4, true);
  let pos = spOff + newSpSize;
  let insertOffset = -1;
  let usesPermNameIdx = -1;
  let androidNsIdx = -1;
  let nameAttrIdx = -1;

  while (pos < workingAxml.length) {
    const cType = wDv.getUint16(pos, true);
    const cHdr = wDv.getUint16(pos + 2, true);
    const cSize = wDv.getUint32(pos + 4, true);

    if (cType === RES_XML_START_ELEMENT) {
      const elNameIdx = wDv.getUint32(pos + cHdr + 4, true);
      const attrStart = wDv.getUint16(pos + cHdr + 8, true);
      const attrSize = wDv.getUint16(pos + cHdr + 10, true);
      const attrCount = wDv.getUint16(pos + cHdr + 12, true);
      const attrsBase = pos + cHdr + attrStart;

      for (let i = 0; i < attrCount; i++) {
        const aOff = attrsBase + i * attrSize;
        const aNs = wDv.getUint32(aOff, true);
        const aName = wDv.getUint32(aOff + 4, true);
        const valType = workingAxml[aOff + 15];
        const valData = wDv.getUint32(aOff + 16, true);

        if (strings[aName] === "extractNativeLibs" && valType === TYPE_INT_BOOLEAN && valData === 0) {
          wDv.setUint32(aOff + 16, 0xffffffff, true);
        }
        if (strings[elNameIdx] === "uses-permission" && strings[aName] === "name" && insertOffset === -1) {
          usesPermNameIdx = elNameIdx;
          androidNsIdx = aNs;
          nameAttrIdx = aName;
        }
      }
    } else if (cType === RES_XML_END_ELEMENT && usesPermNameIdx !== -1 && insertOffset === -1) {
      const elNameIdx = wDv.getUint32(pos + cHdr + 4, true);
      if (elNameIdx === usesPermNameIdx) {
        insertOffset = pos + cSize;
      }
    }
    pos += cSize;
  }

  if (hasPermAlready) {
    return workingAxml;
  }
  if (insertOffset === -1 || usesPermNameIdx === -1 || nameAttrIdx === -1) {
    throw new Error("Could not find existing <uses-permission> element to clone namespace/name indices");
  }

  // Build START_ELEMENT (56 bytes) + END_ELEMENT (24 bytes) = 80 bytes
  const nodeBytes = new Uint8Array(80);
  const nDv = new DataView(nodeBytes.buffer);
  // START_ELEMENT
  nDv.setUint16(0, RES_XML_START_ELEMENT, true);
  nDv.setUint16(2, 16, true);
  nDv.setUint32(4, 56, true);
  nDv.setUint32(8, 0, true);
  nDv.setUint32(12, 0xffffffff, true);
  nDv.setUint32(16, 0xffffffff, true);
  nDv.setUint32(20, usesPermNameIdx, true);
  nDv.setUint16(24, 20, true); // attributeStart
  nDv.setUint16(26, 20, true); // attributeSize
  nDv.setUint16(28, 1, true);  // attributeCount
  // Attribute: android:name = permission
  nDv.setUint32(36, androidNsIdx, true);
  nDv.setUint32(40, nameAttrIdx, true);
  nDv.setUint32(44, permIdx, true);
  nDv.setUint16(48, 8, true);
  nodeBytes[50] = 0;
  nodeBytes[51] = TYPE_STRING;
  nDv.setUint32(52, permIdx, true);

  // END_ELEMENT
  nDv.setUint16(56, RES_XML_END_ELEMENT, true);
  nDv.setUint16(58, 16, true);
  nDv.setUint32(60, 24, true);
  nDv.setUint32(64, 0, true);
  nDv.setUint32(68, 0xffffffff, true);
  nDv.setUint32(72, 0xffffffff, true);
  nDv.setUint32(76, usesPermNameIdx, true);

  const finalOut = new Uint8Array(workingAxml.length + nodeBytes.length);
  finalOut.set(workingAxml.subarray(0, insertOffset), 0);
  finalOut.set(nodeBytes, insertOffset);
  finalOut.set(workingAxml.subarray(insertOffset), insertOffset + nodeBytes.length);
  new DataView(finalOut.buffer).setUint32(4, finalOut.length, true);
  return finalOut;
}
