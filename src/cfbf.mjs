// @summary: Pure-Node Microsoft OLE2 / CFBF (Compound File Binary Format) reader & builder for HWP 5.0 | last-verified: 2026-12-08

const CFBF_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;
const NOSTREAM = 0xffffffff;

export function isCfbfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 512 && buf.subarray(0, 8).equals(CFBF_MAGIC);
}

/**
 * Read an OLE2 / CFBF container buffer and return a Map<streamPath, Buffer>.
 * Stream paths use '/' hierarchy, e.g., "FileHeader", "DocInfo", "BodyText/Section0".
 */
export function readCfbf(buf) {
  if (!isCfbfBuffer(buf)) {
    throw new Error('CFBF_INVALID_MAGIC');
  }

  const majorVersion = buf.readUInt16LE(26);
  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  const sectorSize = 1 << sectorShift; // 512 (v3) or 4096 (v4)
  const miniSectorSize = 1 << miniSectorShift; // 64

  const numFatSectors = buf.readUInt32LE(44);
  const firstDirSector = buf.readUInt32LE(48);
  const miniStreamCutoff = buf.readUInt32LE(56);
  const firstMiniFatSector = buf.readUInt32LE(60);
  const numMiniFatSectors = buf.readUInt32LE(64);
  const firstDifatSector = buf.readUInt32LE(68);
  const numDifatSectors = buf.readUInt32LE(72);

  const sectorOffset = (secId) => (secId + 1) * sectorSize;
  const readSector = (secId) => {
    const start = sectorOffset(secId);
    if (start < 0 || start + sectorSize > buf.length) {
      throw new Error(`CFBF_SECTOR_OUT_OF_RANGE: ${secId}`);
    }
    return buf.subarray(start, start + sectorSize);
  };

  // 1. Collect FAT sector indices from header DIFAT (109 entries) + DIFAT chain
  const fatSectorIds = [];
  for (let i = 0; i < 109; i++) {
    const secId = buf.readUInt32LE(76 + i * 4);
    if (secId !== FREESECT && secId !== ENDOFCHAIN) {
      fatSectorIds.push(secId);
    }
  }
  let difatSec = firstDifatSector;
  let difatCount = 0;
  const entriesPerSector = sectorSize / 4;
  while (difatSec !== ENDOFCHAIN && difatSec !== FREESECT && difatCount < numDifatSectors + 2) {
    const sec = readSector(difatSec);
    for (let i = 0; i < entriesPerSector - 1; i++) {
      const sid = sec.readUInt32LE(i * 4);
      if (sid !== FREESECT && sid !== ENDOFCHAIN) fatSectorIds.push(sid);
    }
    difatSec = sec.readUInt32LE((entriesPerSector - 1) * 4);
    difatCount++;
  }

  // 2. Build FAT array
  const fat = [];
  for (const fatSecId of fatSectorIds.slice(0, Math.max(numFatSectors, fatSectorIds.length))) {
    const sec = readSector(fatSecId);
    for (let i = 0; i < entriesPerSector; i++) {
      fat.push(sec.readUInt32LE(i * 4));
    }
  }

  const readChain = (startSec, expectedSize = null) => {
    const chunks = [];
    let cur = startSec;
    const seen = new Set();
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur !== FATSECT && cur !== DIFSECT && cur < fat.length) {
      if (seen.has(cur)) throw new Error(`CFBF_FAT_CYCLE: ${cur}`);
      seen.add(cur);
      chunks.push(readSector(cur));
      cur = fat[cur];
    }
    const full = Buffer.concat(chunks);
    return expectedSize !== null ? full.subarray(0, expectedSize) : full;
  };

  // 3. Read Directory stream (128 bytes per entry)
  const dirBuf = readChain(firstDirSector);
  const entries = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    const objType = dirBuf.readUInt8(off + 66); // 0=unused, 1=storage, 2=stream, 5=root
    const leftId = dirBuf.readUInt32LE(off + 68);
    const rightId = dirBuf.readUInt32LE(off + 72);
    const childId = dirBuf.readUInt32LE(off + 76);
    const startSec = dirBuf.readUInt32LE(off + 116);
    let streamSize = dirBuf.readUInt32LE(off + 120);
    if (majorVersion >= 4) {
      const high = dirBuf.readUInt32LE(off + 124);
      streamSize += high * 0x100000000;
    }
    const name =
      objType === 0 || nameLen < 2
        ? ''
        : dirBuf.subarray(off, off + Math.min(64, nameLen - 2)).toString('utf16le');

    entries.push({ id: entries.length, name, objType, leftId, rightId, childId, startSec, streamSize });
  }

  if (entries.length === 0 || entries[0].objType !== 5) {
    throw new Error('CFBF_MISSING_ROOT_ENTRY');
  }

  // 4. Build MiniFAT and Root MiniStream if present
  const root = entries[0];
  const miniStream = root.startSec !== ENDOFCHAIN && root.streamSize > 0
    ? readChain(root.startSec, root.streamSize)
    : Buffer.alloc(0);

  const miniFat = [];
  if (firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT && numMiniFatSectors > 0) {
    const miniFatBuf = readChain(firstMiniFatSector);
    for (let i = 0; i + 4 <= miniFatBuf.length; i += 4) {
      miniFat.push(miniFatBuf.readUInt32LE(i));
    }
  }

  const readMiniChain = (startMiniSec, expectedSize) => {
    const chunks = [];
    let cur = startMiniSec;
    const seen = new Set();
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < miniFat.length) {
      if (seen.has(cur)) throw new Error(`CFBF_MINIFAT_CYCLE: ${cur}`);
      seen.add(cur);
      const start = cur * miniSectorSize;
      if (start + miniSectorSize <= miniStream.length) {
        chunks.push(miniStream.subarray(start, start + miniSectorSize));
      } else if (start < miniStream.length) {
        chunks.push(miniStream.subarray(start));
      }
      cur = miniFat[cur];
    }
    return Buffer.concat(chunks).subarray(0, expectedSize);
  };

  // 5. Traverse directory RB-tree under Root Entry to build full stream paths
  const streams = new Map();
  const visited = new Set();

  function walkTree(entryId, prefix) {
    if (entryId === NOSTREAM || entryId >= entries.length || visited.has(entryId)) return;
    visited.add(entryId);
    const e = entries[entryId];
    walkTree(e.leftId, prefix);
    if (e.objType === 1) {
      // Storage
      const nextPrefix = prefix ? `${prefix}/${e.name}` : e.name;
      walkTree(e.childId, nextPrefix);
    } else if (e.objType === 2) {
      // Stream
      const streamPath = prefix ? `${prefix}/${e.name}` : e.name;
      const data =
        e.streamSize === 0
          ? Buffer.alloc(0)
          : e.streamSize < miniStreamCutoff && miniStream.length > 0 && miniFat.length > 0
            ? readMiniChain(e.startSec, e.streamSize)
            : readChain(e.startSec, e.streamSize);
      streams.set(streamPath, data);
    }
    walkTree(e.rightId, prefix);
  }

  walkTree(root.childId, '');
  return streams;
}

/**
 * Build a minimal spec-compliant CFBF v3 (512-byte sector) binary container from a flat/nested map of streams.
 * All streams are stored in regular sectors (miniStreamCutoff = 0) for maximum compatibility & simplicity.
 * Supports up to 1 level of storage nesting (e.g. "FileHeader", "DocInfo", "BodyText/Section0").
 */
export function buildCfbf(streamMap) {
  const sectorSize = 512;
  const entries = [];
  const dataSectors = [];
  const fat = [];

  const allocSectorsForBuffer = (buf) => {
    if (buf.length === 0) return { startSec: ENDOFCHAIN, size: 0 };
    const count = Math.ceil(buf.length / sectorSize);
    const startSec = dataSectors.length;
    for (let i = 0; i < count; i++) {
      const slice = buf.subarray(i * sectorSize, (i + 1) * sectorSize);
      const sec = Buffer.alloc(sectorSize, 0);
      slice.copy(sec);
      dataSectors.push(sec);
      fat.push(i === count - 1 ? ENDOFCHAIN : startSec + i + 1);
    }
    return { startSec, size: buf.length };
  };

  // Group streams into root-level items and storage children
  const storages = new Map();
  const rootItems = [];

  for (const [streamPath, rawData] of Object.entries(streamMap)) {
    const data = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
    const parts = streamPath.split('/').filter(Boolean);
    if (parts.length === 1) {
      rootItems.push({ kind: 'stream', name: parts[0], data });
    } else if (parts.length === 2) {
      const [storageName, childName] = parts;
      if (!storages.has(storageName)) {
        const sObj = { kind: 'storage', name: storageName, children: [] };
        storages.set(storageName, sObj);
        rootItems.push(sObj);
      }
      storages.get(storageName).children.push({ kind: 'stream', name: childName, data });
    } else {
      throw new Error(`CFBF_BUILD_MAX_DEPTH_EXCEEDED: ${streamPath}`);
    }
  }

  // Root entry (id 0)
  entries.push({
    name: 'Root Entry',
    objType: 5,
    leftId: NOSTREAM,
    rightId: NOSTREAM,
    childId: NOSTREAM,
    startSec: ENDOFCHAIN,
    streamSize: 0,
  });

  // Sort helper per MS-CFB spec (shorter name first, then case-insensitive UTF-16 code units)
  const cfbfCompare = (a, b) => {
    if (a.name.length !== b.name.length) return a.name.length - b.name.length;
    return a.name.toUpperCase().localeCompare(b.name.toUpperCase(), 'en');
  };

  const buildBalancedTree = (nodeIds) => {
    if (nodeIds.length === 0) return NOSTREAM;
    const mid = Math.floor(nodeIds.length / 2);
    const id = nodeIds[mid];
    entries[id].leftId = buildBalancedTree(nodeIds.slice(0, mid));
    entries[id].rightId = buildBalancedTree(nodeIds.slice(mid + 1));
    return id;
  };

  const addItems = (items) => {
    const sorted = [...items].sort(cfbfCompare);
    const ids = [];
    for (const item of sorted) {
      const id = entries.length;
      if (item.kind === 'stream') {
        const { startSec, size } = allocSectorsForBuffer(item.data);
        entries.push({
          name: item.name,
          objType: 2,
          leftId: NOSTREAM,
          rightId: NOSTREAM,
          childId: NOSTREAM,
          startSec,
          streamSize: size,
        });
      } else {
        entries.push({
          name: item.name,
          objType: 1,
          leftId: NOSTREAM,
          rightId: NOSTREAM,
          childId: NOSTREAM,
          startSec: 0,
          streamSize: 0,
        });
        entries[id].childId = addItems(item.children);
      }
      ids.push(id);
    }
    return buildBalancedTree(ids);
  };

  entries[0].childId = addItems(rootItems);

  // Serialize Directory sectors
  const dirEntryCountPadded = Math.ceil(entries.length / 4) * 4;
  const dirBuf = Buffer.alloc(dirEntryCountPadded * 128, 0);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const off = i * 128;
    const nameUtf16 = Buffer.from(e.name + '\0', 'utf16le');
    nameUtf16.copy(dirBuf, off, 0, Math.min(64, nameUtf16.length));
    dirBuf.writeUInt16LE(Math.min(64, nameUtf16.length), off + 64);
    dirBuf.writeUInt8(e.objType, off + 66);
    dirBuf.writeUInt8(1, off + 67); // color = black
    dirBuf.writeUInt32LE(e.leftId, off + 68);
    dirBuf.writeUInt32LE(e.rightId, off + 72);
    dirBuf.writeUInt32LE(e.childId, off + 76);
    dirBuf.writeUInt32LE(e.startSec, off + 116);
    dirBuf.writeUInt32LE(e.streamSize, off + 120);
  }
  const dirAlloc = allocSectorsForBuffer(dirBuf);

  // Compute FAT sectors needed (each FAT sector holds 128 entries)
  let numFatSectors = 1;
  while ((fat.length + numFatSectors) > numFatSectors * 128) {
    numFatSectors++;
  }
  const fatSectorIds = [];
  for (let i = 0; i < numFatSectors; i++) {
    fatSectorIds.push(dataSectors.length + i);
    fat.push(FATSECT);
  }
  const fatSectors = [];
  for (let s = 0; s < numFatSectors; s++) {
    const sec = Buffer.alloc(sectorSize);
    for (let i = 0; i < 128; i++) {
      const idx = s * 128 + i;
      sec.writeUInt32LE(idx < fat.length ? fat[idx] : FREESECT, i * 4);
    }
    fatSectors.push(sec);
  }

  // Build 512-byte CFBF Header
  const header = Buffer.alloc(sectorSize, 0);
  CFBF_MAGIC.copy(header, 0);
  header.writeUInt16LE(0x003e, 24); // minor version
  header.writeUInt16LE(0x0003, 26); // major version 3
  header.writeUInt16LE(0xfffe, 28); // little-endian
  header.writeUInt16LE(9, 30); // sector shift = 512
  header.writeUInt16LE(6, 32); // mini sector shift = 64
  header.writeUInt32LE(numFatSectors, 44);
  header.writeUInt32LE(dirAlloc.startSec, 48);
  header.writeUInt32LE(0, 56); // miniStreamCutoff = 0 (all streams in regular FAT)
  header.writeUInt32LE(ENDOFCHAIN, 60); // firstMiniFatSector
  header.writeUInt32LE(0, 64); // numMiniFatSectors
  header.writeUInt32LE(ENDOFCHAIN, 68); // firstDifatSector
  header.writeUInt32LE(0, 72); // numDifatSectors
  for (let i = 0; i < 109; i++) {
    header.writeUInt32LE(i < fatSectorIds.length ? fatSectorIds[i] : FREESECT, 76 + i * 4);
  }

  return Buffer.concat([header, ...dataSectors, ...fatSectors]);
}
