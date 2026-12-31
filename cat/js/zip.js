// ZIP 讀寫（只支持 stored / deflate，不支持 ZIP64 與加密）。瀏覽器與 Node 18+ 共用。
(function (BC) {
  'use strict';
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function pipe(bytes, stream) {
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await out.arrayBuffer());
  }
  const inflateRaw = (bytes) => pipe(bytes, new DecompressionStream('deflate-raw'));
  const deflateRaw = (bytes) => pipe(bytes, new CompressionStream('deflate-raw'));

  const SIG_EOCD = 0x06054b50, SIG_CEN = 0x02014b50, SIG_LOC = 0x04034b50;

  /** 表格打不開：使用者只看到一句，具體原因寫進 console */
  const broken = (why) => { console.warn(why); return new Error('這個文件打不開，請確認是完好的 .xlsx 文件。'); };

  /** 解析 ZIP 目錄。返回 { entries, get(name), raw(name) } */
  function read(input) {
    const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
      if (dv.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw broken('不是有效的 ZIP / xlsx 文件');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    if (count === 0xffff || p === 0xffffffff) throw broken('不支持 ZIP64 格式的文件');
    const dec = new TextDecoder('utf-8');
    const entries = [];
    const byName = new Map();
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== SIG_CEN) throw broken('ZIP 目錄損壞');
      const nameLen = dv.getUint16(p + 28, true);
      const e = {
        flags: dv.getUint16(p + 8, true),
        method: dv.getUint16(p + 10, true),
        time: dv.getUint16(p + 12, true),
        date: dv.getUint16(p + 14, true),
        crc: dv.getUint32(p + 16, true),
        csize: dv.getUint32(p + 20, true),
        usize: dv.getUint32(p + 24, true),
        local: dv.getUint32(p + 42, true),
        name: dec.decode(buf.subarray(p + 46, p + 46 + nameLen)),
      };
      if (e.flags & 1) throw new Error('這個文件加了密碼，請聯絡負責人。');
      if (e.method !== 0 && e.method !== 8) throw broken('不支持的壓縮方式：' + e.method);
      entries.push(e);
      byName.set(e.name, e);
      p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    }
    function raw(name) {
      const e = byName.get(name);
      if (!e) return null;
      if (dv.getUint32(e.local, true) !== SIG_LOC) throw broken('ZIP 條目損壞：' + name);
      const start = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
      return buf.subarray(start, start + e.csize);
    }
    async function get(name) {
      const e = byName.get(name);
      if (!e) return null;
      const data = raw(name);
      return e.method === 0 ? data : inflateRaw(data);
    }
    return { entries, has: (n) => byName.has(n), raw, get };
  }

  /**
   * 寫出 ZIP。items: [{ name, data }]（未壓縮內容，會壓縮）
   * 或 [{ name, rawEntry, rawBytes }]（原樣搬運已壓縮的條目，不重新壓縮）。
   */
  async function write(items) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const it of items) {
      const name = enc.encode(it.name);
      let method, crc, csize, usize, body, time = 0, date = 0x21;
      if (it.rawEntry) {
        ({ method, crc, csize, usize, time, date } = it.rawEntry);
        body = it.rawBytes;
      } else {
        const data = it.data;
        crc = crc32(data);
        usize = data.length;
        const packed = await deflateRaw(data);
        if (packed.length < data.length) { method = 8; body = packed; } else { method = 0; body = data; }
        csize = body.length;
        const d = new Date();
        time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
        date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
      }
      const loc = new Uint8Array(30 + name.length);
      const lv = new DataView(loc.buffer);
      lv.setUint32(0, SIG_LOC, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, method, true); lv.setUint16(10, time, true); lv.setUint16(12, date, true);
      lv.setUint32(14, crc, true); lv.setUint32(18, csize, true); lv.setUint32(22, usize, true);
      lv.setUint16(26, name.length, true);
      loc.set(name, 30);
      const cen = new Uint8Array(46 + name.length);
      const cv = new DataView(cen.buffer);
      cv.setUint32(0, SIG_CEN, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true); cv.setUint16(10, method, true); cv.setUint16(12, time, true);
      cv.setUint16(14, date, true); cv.setUint32(16, crc, true); cv.setUint32(20, csize, true);
      cv.setUint32(24, usize, true); cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true);
      cen.set(name, 46);
      parts.push(loc, body);
      central.push(cen);
      offset += loc.length + body.length;
    }
    const cenSize = central.reduce((s, c) => s + c.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, SIG_EOCD, true); ev.setUint16(8, items.length, true); ev.setUint16(10, items.length, true);
    ev.setUint32(12, cenSize, true); ev.setUint32(16, offset, true);
    const out = new Uint8Array(offset + cenSize + 22);
    let p = 0;
    for (const part of [...parts, ...central, end]) { out.set(part, p); p += part.length; }
    return out;
  }

  /** 這個瀏覽器能不能解壓、壓縮 Excel 文件。內核太舊的（Chromium 103 以前）沒有這種格式，要在打開工具時就說，不能等到導入才出錯 */
  const supported = (() => {
    try { new DecompressionStream('deflate-raw'); new CompressionStream('deflate-raw'); return true; } catch (e) { return false; }
  })();

  BC.zip = { read, write, crc32, supported };
})(typeof globalThis !== 'undefined' ? (globalThis.BC = globalThis.BC || {}) : this);
