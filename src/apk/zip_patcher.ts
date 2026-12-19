import { deflateSync, inflateSync } from "fflate";
import { patchAndroidManifestAxml } from "./axml";
import { addDtNeeded } from "./elf";
import {
  SIGN_CERT_X509,
  SIGN_KEY_PKCS8,
  SIGN_PUB_SPKI,
} from "./signing_key";

const SIG_ALG_RSA_PKCS1_V15_SHA256 = 0x0103;
const APK_SIG_BLOCK_V2_ID = 0x7109871a;
const VERITY_PADDING_BLOCK_ID = 0x42726577;
const CHUNK_SIZE = 1024 * 1024;

// Standard IEEE CRC32
const CRC_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
  let c = i;

  for (let k = 0; k < 8; k++) {
    c = (c & 1)
      ? (0xedb88320 ^ (c >>> 1))
      : (c >>> 1);
  }

  CRC_TABLE[i] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;

  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }

  return (c ^ 0xffffffff) >>> 0;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);

  let off = 0;

  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }

  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function u64le(n: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}

function lenPrefixed(data: Uint8Array): Uint8Array {
  return concatBytes([u32le(data.length), data]);
}

interface ZipEntry {
  name: string;
  nameBytes: Uint8Array;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  extAttr: number;
  rawData: Uint8Array;
}

function parseZip(apk: Uint8Array): ZipEntry[] {
  const dv = new DataView(
    apk.buffer,
    apk.byteOffset,
    apk.byteLength
  );

  let eocdOff = -1;
  const minOff = Math.max(0, apk.length - 65557);

  for (let i = apk.length - 22; i >= minOff; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }

  if (eocdOff === -1) {
    throw new Error("ZIP EOCD not found");
  }

  const entryCount = dv.getUint16(eocdOff + 10, true);
  const cdOff = dv.getUint32(eocdOff + 16, true);

  const dec = new TextDecoder();
  const entries: ZipEntry[] = [];

  let pos = cdOff;

  for (let i = 0; i < entryCount; i++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("Bad CD signature");
    }

    const flags = dv.getUint16(pos + 8, true);
    const method = dv.getUint16(pos + 10, true);
    const dosTime = dv.getUint16(pos + 12, true);
    const dosDate = dv.getUint16(pos + 14, true);
    const crc = dv.getUint32(pos + 16, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const extAttr = dv.getUint32(pos + 38, true);
    const lfhOff = dv.getUint32(pos + 42, true);

    const nameBytes = apk.subarray(
      pos + 46,
      pos + 46 + nameLen
    );

    const name = dec.decode(nameBytes);

    if (dv.getUint32(lfhOff, true) !== 0x04034b50) {
      throw new Error(`Bad LFH for ${name}`);
    }

    const lfhNameLen = dv.getUint16(lfhOff + 26, true);
    const lfhExtraLen = dv.getUint16(lfhOff + 28, true);

    const dataStart =
      lfhOff + 30 + lfhNameLen + lfhExtraLen;

    const rawData = apk.subarray(
      dataStart,
      dataStart + compSize
    );

    entries.push({
      name,
      nameBytes,
      flags: flags & ~0x08,
      method,
      dosTime,
      dosDate,
      crc,
      compSize,
      uncompSize,
      extAttr,
      rawData,
    });

    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function buildZipUnsigned(entries: ZipEntry[]): {
  entriesBuf: Uint8Array;
  cdBuf: Uint8Array;
  eocdBuf: Uint8Array;
} {
  const lfhParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];

  let offset = 0;

  for (const e of entries) {
    // Align stored native libraries to 4096 bytes.
    // Other stored entries are aligned to 4 bytes.
    let padLen = 0;

    if (e.method === 0) {
      const align = e.name.endsWith(".so") ? 4096 : 4;
      const dataPos = offset + 30 + e.nameBytes.length;
      const rem = dataPos % align;

      if (rem !== 0) {
        padLen = align - rem;

        // A ZIP extra field requires a 4-byte header.
        if (padLen < 4) {
          padLen += align;
        }
      }
    }

    const lfh = new Uint8Array(
      30 + e.nameBytes.length + padLen
    );

    const lDv = new DataView(lfh.buffer);

    lDv.setUint32(0, 0x04034b50, true);
    lDv.setUint16(4, 20, true);
    lDv.setUint16(6, e.flags, true);
    lDv.setUint16(8, e.method, true);
    lDv.setUint16(10, e.dosTime, true);
    lDv.setUint16(12, e.dosDate, true);
    lDv.setUint32(14, e.crc, true);
    lDv.setUint32(18, e.compSize, true);
    lDv.setUint32(22, e.uncompSize, true);
    lDv.setUint16(26, e.nameBytes.length, true);
    lDv.setUint16(28, padLen, true);

    lfh.set(e.nameBytes, 30);

    // Android ZIP alignment extra field.
    if (padLen >= 4) {
      const extraDv = new DataView(
        lfh.buffer,
        30 + e.nameBytes.length,
        padLen
      );

      extraDv.setUint16(0, 0xd935, true);
      extraDv.setUint16(2, padLen - 4, true);
    }

    lfhParts.push(lfh, e.rawData);

    const cd = new Uint8Array(
      46 + e.nameBytes.length
    );

    const cDv = new DataView(cd.buffer);

    cDv.setUint32(0, 0x02014b50, true);
    cDv.setUint16(4, 20, true);
    cDv.setUint16(6, 20, true);
    cDv.setUint16(8, e.flags, true);
    cDv.setUint16(10, e.method, true);
    cDv.setUint16(12, e.dosTime, true);
    cDv.setUint16(14, e.dosDate, true);
    cDv.setUint32(16, e.crc, true);
    cDv.setUint32(20, e.compSize, true);
    cDv.setUint32(24, e.uncompSize, true);
    cDv.setUint16(28, e.nameBytes.length, true);
    cDv.setUint16(30, 0, true);
    cDv.setUint16(32, 0, true);
    cDv.setUint16(34, 0, true);
    cDv.setUint16(36, 0, true);
    cDv.setUint32(38, e.extAttr, true);
    cDv.setUint32(42, offset, true);

    cd.set(e.nameBytes, 46);
    cdParts.push(cd);

    offset += lfh.length + e.rawData.length;
  }

  const entriesBuf = concatBytes(lfhParts);
  const cdBuf = concatBytes(cdParts);

  const eocdBuf = new Uint8Array(22);
  const eDv = new DataView(eocdBuf.buffer);

  eDv.setUint32(0, 0x06054b50, true);
  eDv.setUint16(8, entries.length, true);
  eDv.setUint16(10, entries.length, true);
  eDv.setUint32(12, cdBuf.length, true);
  eDv.setUint32(16, entriesBuf.length, true);

  return {
    entriesBuf,
    cdBuf,
    eocdBuf,
  };
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const buf = await globalThis.crypto.subtle.digest(
    "SHA-256",
    toArrayBuffer(data)
  );
  
  return new Uint8Array(buf);
}

async function computeApkV2Digest(
  sections: Uint8Array[]
): Promise<Uint8Array> {
  const chunkDigests: Uint8Array[] = [];

  for (const sec of sections) {
    for (
      let off = 0;
      off < sec.length;
      off += CHUNK_SIZE
    ) {
      const slice = sec.subarray(
        off,
        Math.min(sec.length, off + CHUNK_SIZE)
      );

      const payload = new Uint8Array(
        5 + slice.length
      );

      payload[0] = 0xa5;

      new DataView(payload.buffer).setUint32(
        1,
        slice.length,
        true
      );

      payload.set(slice, 5);

      chunkDigests.push(await sha256(payload));
    }
  }

  const top = new Uint8Array(
    5 + chunkDigests.length * 32
  );

  top[0] = 0x5a;

  new DataView(top.buffer).setUint32(
    1,
    chunkDigests.length,
    true
  );

  for (let i = 0; i < chunkDigests.length; i++) {
    top.set(chunkDigests[i], 5 + i * 32);
  }

  return await sha256(top);
}

async function signApkV2(
  entriesBuf: Uint8Array,
  cdBuf: Uint8Array,
  eocdBuf: Uint8Array
): Promise<Uint8Array> {
  const topDigest = await computeApkV2Digest([
    entriesBuf,
    cdBuf,
    eocdBuf,
  ]);

  const digests = lenPrefixed(
    concatBytes([
      u32le(SIG_ALG_RSA_PKCS1_V15_SHA256),
      lenPrefixed(topDigest),
    ])
  );

  const certs = lenPrefixed(SIGN_CERT_X509);
  const attrs = new Uint8Array(0);

  const signedData = concatBytes([
    lenPrefixed(digests),
    lenPrefixed(certs),
    lenPrefixed(attrs),
  ]);

  const privKey = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(SIGN_KEY_PKCS8),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const rawSig = new Uint8Array(
    await globalThis.crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      privKey,
      toArrayBuffer(signedData)
    )
  );

  const signatures = lenPrefixed(
    concatBytes([
      u32le(SIG_ALG_RSA_PKCS1_V15_SHA256),
      lenPrefixed(rawSig),
    ])
  );

  const signer = concatBytes([
    lenPrefixed(signedData),
    lenPrefixed(signatures),
    lenPrefixed(SIGN_PUB_SPKI),
  ]);

  const v2Value = lenPrefixed(
    lenPrefixed(signer)
  );

  const v2Pair = concatBytes([
    u64le(4 + v2Value.length),
    u32le(APK_SIG_BLOCK_V2_ID),
    v2Value,
  ]);

  // Pad signing block to a 4096-byte boundary.
  const rawBlockSize =
    8 + v2Pair.length + 8 + 16;

  const totalWithPad =
    (entriesBuf.length + rawBlockSize) % 4096;

  let pairs = v2Pair;

  if (totalWithPad !== 0) {
    let need = 4096 - totalWithPad;

    if (need < 12) {
      need += 4096;
    }

    const padValLen = need - 12;

    const padPair = concatBytes([
      u64le(4 + padValLen),
      u32le(VERITY_PADDING_BLOCK_ID),
      new Uint8Array(padValLen),
    ]);

    pairs = concatBytes([
      v2Pair,
      padPair,
    ]);
  }

  const sizeField = u64le(
    pairs.length + 8 + 16
  );

  const magic = new TextEncoder().encode(
    "APK Sig Block 42"
  );

  const sigBlock = concatBytes([
    sizeField,
    pairs,
    sizeField,
    magic,
  ]);

  // Update EOCD central directory offset.
  const finalEocd = new Uint8Array(eocdBuf);

  new DataView(finalEocd.buffer).setUint32(
    16,
    entriesBuf.length + sigBlock.length,
    true
  );

  return concatBytes([
    entriesBuf,
    sigBlock,
    cdBuf,
    finalEocd,
  ]);
}

export async function patchAndSignApk(
  apkBytes: Uint8Array,
  nativeLibBytes: Uint8Array,
  libName: string,
  onProgress?: (msg: string) => void
): Promise<Uint8Array> {
  if (!/^lib[a-zA-Z0-9_]+\.so$/.test(libName)) {
    throw new Error(
      `Invalid native library name: ${libName}`
    );
  }

  onProgress?.("Parsing APK ZIP directory...");

  const origEntries = parseZip(apkBytes);

  const libPath = `lib/arm64-v8a/${libName}`;

  const outEntries: ZipEntry[] = [];

  let hasManifest = false;
  let hasOvrPlugin = false;

  for (const e of origEntries) {
    // Remove old APK v1 signatures.
    if (
      e.name === "META-INF/MANIFEST.MF" ||
      (
        e.name.startsWith("META-INF/") &&
        /\.(SF|RSA|DSA|EC)$/i.test(e.name)
      )
    ) {
      continue;
    }

    // Patch Android manifest.
    if (e.name === "AndroidManifest.xml") {
      onProgress?.(
        "Patching AndroidManifest.xml (MANAGE_EXTERNAL_STORAGE)..."
      );

      const plain = e.method === 8
        ? inflateSync(e.rawData)
        : e.rawData;

      const patched = patchAndroidManifestAxml(plain);

      const comp = deflateSync(
        patched,
        { level: 6 }
      );

      outEntries.push({
        ...e,
        method: 8,
        crc: crc32(patched),
        compSize: comp.length,
        uncompSize: patched.length,
        rawData: comp,
      });

      hasManifest = true;
    }

    // Inject our native library dependency into OVRPlugin.
    else if (
      e.name === "lib/arm64-v8a/libOVRPlugin.so"
    ) {
      onProgress?.(
        `Injecting DT_NEEDED: ${libName} into libOVRPlugin.so...`
      );

      const plain = e.method === 8
        ? inflateSync(e.rawData)
        : e.rawData;

      const patched = addDtNeeded(
        plain,
        libName
      );

      const useStored = e.method === 0;

      const dataOut = useStored
        ? patched
        : deflateSync(patched, { level: 6 });

      outEntries.push({
        ...e,
        method: useStored ? 0 : 8,
        crc: crc32(patched),
        compSize: dataOut.length,
        uncompSize: patched.length,
        rawData: dataOut,
      });

      hasOvrPlugin = true;
    }

    // Replace any existing copy of our target library.
    else if (e.name === libPath) {
      continue;
    }

    // Keep everything else untouched.
    else {
      outEntries.push(e);
    }
  }

  if (!hasManifest) {
    throw new Error(
      "AndroidManifest.xml not found in APK"
    );
  }

  if (!hasOvrPlugin) {
    throw new Error(
      "lib/arm64-v8a/libOVRPlugin.so not found in APK"
    );
  }

  onProgress?.(`Adding ${libPath}...`);

  // Native libraries are stored uncompressed so they can be
  // directly memory-mapped from the APK.
  // buildZipUnsigned() aligns stored .so entries to 4096 bytes.
  outEntries.push({
    name: libPath,
    nameBytes: new TextEncoder().encode(libPath),
    flags: 0,
    method: 0,
    dosTime: 0,
    dosDate: 0x5421,
    crc: crc32(nativeLibBytes),
    compSize: nativeLibBytes.length,
    uncompSize: nativeLibBytes.length,
    extAttr: 0,
    rawData: nativeLibBytes,
  });

  onProgress?.(
    "Rebuilding APK & signing (APK Signature Scheme v2)..."
  );

  const {
    entriesBuf,
    cdBuf,
    eocdBuf,
  } = buildZipUnsigned(outEntries);

  return await signApkV2(
    entriesBuf,
    cdBuf,
    eocdBuf
  );
}

// Backwards-compatible TWD entry point.
export async function patchAndSignTwdApk(
  apkBytes: Uint8Array,
  libTwdModsBytes: Uint8Array,
  onProgress?: (msg: string) => void
): Promise<Uint8Array> {
  return patchAndSignApk(
    apkBytes,
    libTwdModsBytes,
    "libtwdmods.so",
    onProgress
  );
}
