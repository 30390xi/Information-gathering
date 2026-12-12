/**
 * 极简 ZIP 读写（Office 文档 .xlsx / .docx 就是 ZIP）：只用 Node 自带的 zlib，不引第三方库。
 * 读：支持「存储」和「deflate」两种压缩方式（Office、WPS 生成的文件都是这两种）；写：deflate，文件名按 UTF-8。
 * 另有边读边压缩的写法（ZipWriter，本机采集器安装包里的 Node 运行环境上百 MB，不整个读进内存），
 * 和给 Mac 用的文件权限（mode：可执行文件 0o755，macOS 的「归档实用工具」解压时会保留）。
 */
import { createReadStream } from "node:fs";
import * as zlib from "node:zlib";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

const nativeCrc32 = (zlib as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;

/** CRC-32；prev 是前面那段的结果（分块计算时用） */
export function crc32(buf: Uint8Array, prev = 0): number {
  if (nativeCrc32) return nativeCrc32(buf, prev) >>> 0;
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 读出 ZIP 里的全部文件（文件名 → 内容）；不是 ZIP 或已损坏时抛错 */
export function readZip(buf: Buffer): Map<string, Buffer> {
  return new Map([...readZipEntries(buf)].map(([name, e]) => [name, e.data]));
}

/** 同 readZip，另外带上文件权限（Unix 的 mode；Windows 打的包没有，为 null） */
export function readZipEntries(buf: Buffer): Map<string, { data: Buffer; mode: number | null }> {
  // 从末尾找「中央目录结束」记录（后面可能跟最长 64 KB 的注释）
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是有效的 Office 文件（ZIP 结构不完整）");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, { data: Buffer; mode: number | null }>();
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("ZIP 中央目录损坏");
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error("ZIP 文件头损坏");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + compSize);
    const mode = madeBy === 3 ? (external >>> 16) & 0o7777 : null;
    if (method === 0) out.set(name, { data: Buffer.from(data), mode });
    else if (method === 8) out.set(name, { data: inflateRawSync(data), mode });
    else throw new Error(`不支持的压缩方式（${method}）`);
  }
  return out;
}

/** mode：Unix 文件权限（例如 0o755），给 Mac 的安装包用；不写就是普通文件 */
export type ZipEntry = { name: string; data: Buffer | string; mode?: number };

type ZipRecord = { name: Buffer; crc: number; compSize: number; size: number; offset: number; mode?: number };

// 固定时间戳（2026-01-01 00:00），同样的内容生成同样的文件
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function localHeader(r: ZipRecord): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0x0800, 6); // UTF-8 文件名
  h.writeUInt16LE(8, 8);
  h.writeUInt16LE(DOS_TIME, 10);
  h.writeUInt16LE(DOS_DATE, 12);
  h.writeUInt32LE(r.crc, 14);
  h.writeUInt32LE(r.compSize, 18);
  h.writeUInt32LE(r.size, 22);
  h.writeUInt16LE(r.name.length, 26);
  h.writeUInt16LE(0, 28);
  return Buffer.concat([h, r.name]);
}

function centralHeader(r: ZipRecord): Buffer {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  // 带权限的写成「Unix 打的包」（高字节 3），解压工具才会按外部属性的高 16 位设置权限
  h.writeUInt16LE(r.mode === undefined ? 20 : (3 << 8) | 20, 4);
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(0x0800, 8);
  h.writeUInt16LE(8, 10);
  h.writeUInt16LE(DOS_TIME, 12);
  h.writeUInt16LE(DOS_DATE, 14);
  h.writeUInt32LE(r.crc, 16);
  h.writeUInt32LE(r.compSize, 20);
  h.writeUInt32LE(r.size, 24);
  h.writeUInt16LE(r.name.length, 28);
  h.writeUInt32LE(r.mode === undefined ? 0 : ((0o100000 | r.mode) << 16) >>> 0, 38);
  h.writeUInt32LE(r.offset, 42);
  return Buffer.concat([h, r.name]);
}

function endRecord(count: number, cdSize: number, cdOffset: number): Buffer {
  if (count > 0xffff || cdOffset > 0xffffffff) throw new Error("ZIP 太大（文件超过 65535 个或超过 4 GB）");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(cdOffset, 16);
  return end;
}

/** 一个小文件的本地头 + 压缩后的数据 */
function packSmall(e: ZipEntry, offset: number): { record: ZipRecord; bytes: Buffer } {
  const raw = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : e.data;
  const comp = deflateRawSync(raw, { level: 6 });
  const record: ZipRecord = { name: Buffer.from(e.name, "utf8"), crc: crc32(raw), compSize: comp.length, size: raw.length, offset, mode: e.mode };
  return { record, bytes: Buffer.concat([localHeader(record), comp]) };
}

/** 打包成 ZIP */
export function writeZip(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const records: ZipRecord[] = [];
  let offset = 0;
  for (const e of entries) {
    const { record, bytes } = packSmall(e, offset);
    parts.push(bytes);
    records.push(record);
    offset += bytes.length;
  }
  const cd = Buffer.concat(records.map(centralHeader));
  return Buffer.concat([...parts, cd, endRecord(records.length, cd.length, offset)]);
}

/**
 * 边写边压缩的 ZIP：write 把数据交给文件或网络（返回的 Promise 结束才写下一块）。
 * 大文件按块读、按块压缩（压缩结果先留在内存，Node 运行环境压完约 40 MB），不整个读进内存。
 * 写完主体后可以只取中央目录（centralDirectory）存起来，下载时用 zipTail 在后面追加小文件（预先填好的设置）。
 */
export class ZipWriter {
  private offset = 0;
  private records: ZipRecord[] = [];
  private readonly write: (chunk: Buffer) => Promise<void>;
  constructor(write: (chunk: Buffer) => Promise<void>) {
    this.write = write;
  }

  get bodyLength(): number {
    return this.offset;
  }

  async addBuffer(name: string, data: Buffer | string, mode?: number): Promise<void> {
    const { record, bytes } = packSmall({ name, data, mode }, this.offset);
    await this.write(bytes);
    this.records.push(record);
    this.offset += bytes.length;
  }

  async addFile(name: string, path: string, mode?: number): Promise<void> {
    let crc = 0;
    let size = 0;
    const out: Buffer[] = [];
    let compSize = 0;
    await new Promise<void>((resolve, reject) => {
      const deflate = zlib.createDeflateRaw({ level: 6 });
      deflate.on("data", (c: Buffer) => {
        out.push(c);
        compSize += c.length;
      });
      deflate.on("end", resolve);
      deflate.on("error", reject);
      const input = createReadStream(path, { highWaterMark: 1 << 20 });
      input.on("data", (c) => {
        const chunk = c as Buffer;
        crc = crc32(chunk, crc);
        size += chunk.length;
      });
      input.on("error", reject);
      input.pipe(deflate);
    });
    if (size > 0xffffffff) throw new Error(`${name} 太大，ZIP 放不下`);
    const record: ZipRecord = { name: Buffer.from(name, "utf8"), crc, compSize, size, offset: this.offset, mode };
    const header = localHeader(record);
    await this.write(header);
    for (const c of out) await this.write(c);
    this.records.push(record);
    this.offset += header.length + compSize;
  }

  /** 中央目录（不含结尾记录），配合 zipTail 使用 */
  centralDirectory(): { cd: Buffer; count: number } {
    return { cd: Buffer.concat(this.records.map(centralHeader)), count: this.records.length };
  }

  /** 写中央目录和结尾，完成一个完整的 ZIP */
  async finish(): Promise<void> {
    const { cd, count } = this.centralDirectory();
    await this.write(Buffer.concat([cd, endRecord(count, cd.length, this.offset)]));
  }
}

/**
 * 在 ZipWriter 写好的主体（bodyLength 字节，没有中央目录）后面追加几个小文件，返回剩下的全部字节：
 * 追加的文件 + 原来的中央目录 + 追加文件的中央目录 + 结尾。主体 + 返回值 = 完整的 ZIP。
 */
export function zipTail(base: { cd: Buffer; count: number; bodyLength: number }, extra: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const records: ZipRecord[] = [];
  let offset = base.bodyLength;
  for (const e of extra) {
    const { record, bytes } = packSmall(e, offset);
    parts.push(bytes);
    records.push(record);
    offset += bytes.length;
  }
  const cd = Buffer.concat([base.cd, ...records.map(centralHeader)]);
  return Buffer.concat([...parts, cd, endRecord(base.count + records.length, cd.length, offset)]);
}

/** XML 文本转义，顺带去掉 XML 不允许的控制字符 */
export function xmlEscape(v: string): string {
  return v
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 反转义（读取 Office 文件里的文本） */
export function xmlUnescape(v: string): string {
  return v
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number.parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
