/** A ZIP of files that are compressed already or small: stored, not packed. */
import { crc32 } from 'node:zlib';

export function zip(files: ReadonlyArray<{ name: string; bytes: Buffer }>): Buffer {
  const parts: Buffer[] = [], index: Buffer[] = [], used = new Set<string>();
  let offset = 0;
  for (const file of files) {
    let name = file.name;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = file.name.replace(/(\.[^.]*)?$/, ` (${n})$1`);
    used.add(name.toLowerCase());
    const label = Buffer.from(name, 'utf8'), size = file.bytes.length, sum = crc32(file.bytes);
    /** The fields both headers share: UTF-8 names, stored, 1980-01-01. */
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x0800, 2);
    fields.writeUInt16LE(0x21, 8);
    fields.writeUInt32LE(sum, 10);
    fields.writeUInt32LE(size, 14);
    fields.writeUInt32LE(size, 18);
    fields.writeUInt16LE(label.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), fields, label, file.bytes);
    const entry = Buffer.alloc(14);
    entry.writeUInt32LE(offset, 10);
    index.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), fields, entry, label);
    offset += 30 + label.length + size;
  }
  const directory = Buffer.concat(index), end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...parts, directory, Buffer.from('PK\x05\x06', 'latin1'), end]);
}
