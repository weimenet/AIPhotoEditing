/* Copy source metadata into newly rendered JPEG/PNG without copying source pixels. */
(function () {
  'use strict';

  const pngSignature = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const jpegStart = Uint8Array.of(255, 216);
  const encoder = new TextEncoder();
  const jfifHeader = encoder.encode('JFIF\0');
  const decoder = new TextDecoder();
  const exifHeader = encoder.encode('Exif\0\0');
  const xmpHeader = encoder.encode('http://ns.adobe.com/xap/1.0/\0');
  const extendedXmpHeader = encoder.encode('http://ns.adobe.com/xmp/extension/\0');
  const iccHeader = encoder.encode('ICC_PROFILE\0');
  const photoshopHeader = encoder.encode('Photoshop 3.0\0');
  const xmpKey = 'XML:com.adobe.xmp';
  const textTypes = new Set(['tEXt', 'zTXt', 'iTXt']);

  const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    return value;
  });
  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const startsWith = (bytes, signature) => signature.every((value, index) => bytes[index] === value);
  const fourCC = (bytes, offset = 0) => String.fromCharCode(...bytes.subarray(offset, offset + 4));

  function concat(parts) {
    const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return bytes;
  }

  function* pngChunks(bytes) {
    const data = view(bytes);
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = data.getUint32(offset);
      const end = offset + 12 + length;
      if (end > bytes.length) throw new Error('PNG 数据块不完整');
      const type = fourCC(bytes, offset + 4);
      yield { type, data: bytes.subarray(offset + 8, end - 4), raw: bytes.subarray(offset, end) };
      if (type === 'IEND') return;
      offset = end;
    }
    throw new Error('PNG 缺少结束块');
  }

  function pngChunk(type, data) {
    const result = new Uint8Array(data.length + 12);
    result.set(encoder.encode(type), 4);
    result.set(data, 8);
    let crc = 0xffffffff;
    for (let index = 4; index < result.length - 4; index++) {
      crc = (crc >>> 8) ^ crcTable[(crc ^ result[index]) & 255];
    }
    view(result).setUint32(0, data.length);
    view(result).setUint32(result.length - 4, crc ^ 0xffffffff);
    return result;
  }

  async function deflate(bytes, decompress = false) {
    const stream = decompress ? new DecompressionStream('deflate') : new CompressionStream('deflate');
    const result = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
    return new Uint8Array(result);
  }

  async function pngText(chunk) {
    const { data, type } = chunk;
    const end = data.indexOf(0);
    if (end < 1) throw new Error('PNG 文本字段无效');
    if (type === 'tEXt') return data.subarray(end + 1);
    if (type === 'zTXt') return deflate(data.subarray(end + 2), true);
    const languageEnd = data.indexOf(0, end + 3);
    const translatedEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1);
    if (translatedEnd < 0) throw new Error('PNG 国际文本字段无效');
    const value = data.subarray(translatedEnd + 1);
    return data[end + 1] ? deflate(value, true) : value;
  }

  function addText(keyword, bytes) {
    return pngChunk('iTXt', concat([encoder.encode(keyword + '\0\0\0\0\0'), bytes]));
  }

  function parseJpeg(bytes, metadata) {
    const data = view(bytes);
    const profiles = [];
    const photoshop = [];
    let profileCount = 0;
    for (let offset = 2; bytes[offset] === 255;) {
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      const length = data.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) throw new Error('JPEG 元数据段不完整');
      const segment = bytes.subarray(offset + 2, offset + length);
      offset += length;
      if (marker === 0xe1 && startsWith(segment, exifHeader)) metadata.exif = segment.subarray(exifHeader.length);
      if (marker === 0xe1 && startsWith(segment, xmpHeader)) metadata.xmp = segment.subarray(xmpHeader.length);
      if (marker === 0xe1 && startsWith(segment, extendedXmpHeader)) metadata.warnings.add('扩展 XMP 保存在项目原图');
      if (marker === 0xe2 && startsWith(segment, iccHeader)) {
        const index = segment[iccHeader.length];
        profileCount = segment[iccHeader.length + 1];
        if (index > 0) profiles[index - 1] = segment.subarray(iccHeader.length + 2);
      }
      if (marker === 0xed && startsWith(segment, photoshopHeader)) photoshop.push(segment.subarray(photoshopHeader.length));
      if (marker === 0xfe) {
        metadata.text.push(pngChunk('tEXt', concat([encoder.encode('Comment\0'), segment])));
        metadata.comments.push(segment.slice());
      }
      if (marker === 0xe0 && startsWith(segment, encoder.encode('JFIF\0')) && segment.length >= 12) {
        const jfif = view(segment);
        const unit = segment[7];
        const multiplier = unit === 1 ? 100/2.54 : unit === 2 ? 100 : 1;
        const resolution = new Uint8Array(9);
        view(resolution).setUint32(0, Math.round(jfif.getUint16(8)*multiplier));
        view(resolution).setUint32(4, Math.round(jfif.getUint16(10)*multiplier));
        resolution[8] = unit === 1 || unit === 2 ? 1 : 0;
        if (resolution[8] || jfif.getUint16(8) !== jfif.getUint16(10)) metadata.resolution = resolution;
      }
    }
    if (profileCount && Array.from({ length: profileCount }, (_, index) => profiles[index]).every(Boolean)) {
      metadata.icc = concat(profiles.slice(0, profileCount));
    } else if (profileCount || profiles.length) metadata.warnings.add('原图 ICC 数据不完整');
    if (photoshop.length) metadata.iptc = photoshopIptc(concat(photoshop));
  }

  function photoshopIptc(bytes) {
    const data = view(bytes);
    for (let offset = 0; offset + 12 <= bytes.length && fourCC(bytes, offset) === '8BIM';) {
      const nameLength = bytes[offset + 6] + 1;
      const sizeOffset = offset + 6 + nameLength + (nameLength % 2);
      if (sizeOffset + 4 > bytes.length) return null;
      const length = data.getUint32(sizeOffset);
      const start = sizeOffset + 4;
      if (start + length > bytes.length) return null;
      if (data.getUint16(offset + 4) === 0x0404 && length) return bytes.subarray(start, start + length);
      offset = start + length + (length % 2);
    }
    return null;
  }

  async function readSource(bytes, metadata) {
    if (startsWith(bytes, pngSignature)) {
      for (const chunk of pngChunks(bytes)) {
        const { type, data } = chunk;
        if (type === 'eXIf') metadata.exif = data;
        if (type === 'iCCP') metadata.icc = await deflate(data.subarray(data.indexOf(0) + 2), true);
        if (type === 'pHYs') metadata.resolution = data;
        if (!textTypes.has(type)) continue;
        const key = decoder.decode(data.subarray(0, data.indexOf(0)));
        if (key === xmpKey) metadata.xmp = await pngText(chunk);
        else if (/^raw profile type (exif|app1)$/i.test(key)) {
          if (metadata.exif) continue;
          const raw = decoder.decode(await pngText(chunk)).trim().split(/\r?\n/).slice(2).join('').replace(/\s/g, '');
          if (!/^(?:[a-f\d]{2})+$/i.test(raw)) throw new Error('PNG EXIF 文本无效');
          metadata.exif = stripExifHeader(Uint8Array.from(raw.match(/../g), hex => parseInt(hex, 16)));
        } else if (!/^(?:date:(?:modify|timestamp)|modify\s*date|modification\s*time)$/i.test(key)) {
          metadata.text.push(chunk.raw);
          if (!/^raw profile type/i.test(key)) {
            try {
              const value = decoder.decode(await pngText(chunk));
              if (value) metadata.comments.push(encoder.encode(key && !/^comment$/i.test(key) ? key + ': ' + value : value));
            } catch (error) { /* 文本字段仍按原块写入 PNG */ }
          }
        }
      }
    } else if (bytes[0] === 255 && bytes[1] === 216) {
      parseJpeg(bytes, metadata);
    } else if (fourCC(bytes) === 'RIFF' && fourCC(bytes, 8) === 'WEBP') {
      const data = view(bytes);
      for (let offset = 12; offset + 8 <= bytes.length;) {
        const length = data.getUint32(offset + 4, true);
        const end = offset + 8 + length;
        if (end > bytes.length) throw new Error('WebP 元数据块不完整');
        const content = bytes.subarray(offset + 8, end);
        const type = fourCC(bytes, offset);
        if (type === 'EXIF') metadata.exif = stripExifHeader(content);
        if (type === 'XMP ') metadata.xmp = content;
        if (type === 'ICCP') metadata.icc = content;
        offset = end + length % 2;
      }
    } else metadata.warnings.add('此源格式的元数据保存在项目原图');
  }

  function stripExifHeader(bytes) {
    return startsWith(bytes, exifHeader) ? bytes.subarray(exifHeader.length) : bytes;
  }

  function updateExif(source, width, height, now, thumbnail = null) {
    const bytes = source.slice();
    const data = view(bytes);
    const order = String.fromCharCode(bytes[0], bytes[1]);
    const little = order === 'II';
    if ((!little && order !== 'MM') || data.getUint16(2, little) !== 42) throw new Error('EXIF TIFF 头无效');
    const u16 = offset => data.getUint16(offset, little);
    const u32 = offset => data.getUint32(offset, little);
    const time = now.toISOString().slice(0, 19).replace(/-/g, ':').replace('T', ' ') + '\0';
    let exifOffset = 0;
    const rootOffset = u32(4);
    const rootPointer = rootOffset + 2 + u16(rootOffset) * 12;

    function updateDirectory(offset, root) {
      const count = u16(offset);
      const end = offset + 2 + count * 12;
      if (end + 4 > bytes.length) throw new Error('EXIF 目录不完整');
      for (let entry = offset + 2; entry < end; entry += 12) {
        const tag = u16(entry);
        const type = u16(entry + 2);
        const count = u32(entry + 4);
        const position = entry + 8;
        if (root && tag === 0x8769 && count === 1 && type === 4) exifOffset = u32(position);
        const number = root
          ? ({ 0x0112: 1, 0x0100: width, 0x0101: height })[tag]
          : ({ 0xa001: 1, 0xa002: width, 0xa003: height })[tag];
        if (number !== undefined && count === 1 && (type === 3 || type === 4)) {
          if (type === 3 && number <= 65535) data.setUint16(position, number, little);
          else {
            data.setUint16(entry + 2, 4, little);
            data.setUint32(position, number, little);
          }
        }
        const replacement = root && tag === 0x0132 ? time : !root && tag === 0x9010 ? '+00:00\0' : null;
        if (replacement && type === 2 && count >= replacement.length) {
          const address = u32(position);
          if (address + count <= bytes.length) {
            bytes.fill(0, address, address + count);
            bytes.set(encoder.encode(replacement), address);
          }
        }
      }
      if (root) {
        // Drop the source thumbnail and its directory; a fresh IFD1 is appended below when requested.
        const oldThumbnail = u32(rootPointer);
        if (oldThumbnail && oldThumbnail + 2 <= bytes.length) {
          const entriesEnd = oldThumbnail + 2 + 12 * u16(oldThumbnail);
          let jpegOffset = 0, jpegLength = 0;
          if (entriesEnd + 4 <= bytes.length) {
            for (let entry = oldThumbnail + 2; entry < entriesEnd; entry += 12) {
              if (u16(entry + 2) !== 4 || u32(entry + 4) !== 1) continue;
              if (u16(entry) === 0x0201) jpegOffset = u32(entry + 8);
              if (u16(entry) === 0x0202) jpegLength = u32(entry + 8);
            }
            if (jpegLength >= 4 && jpegOffset >= entriesEnd + 4 && jpegOffset + jpegLength <= bytes.length &&
                bytes[jpegOffset] === 255 && bytes[jpegOffset + 1] === 216) {
              bytes.fill(0, jpegOffset, jpegOffset + jpegLength);
            }
          }
        }
        data.setUint32(rootPointer, 0, little);
      }
    }

    updateDirectory(rootOffset, true);
    if (exifOffset) updateDirectory(exifOffset, false);
    if (!thumbnail || !thumbnail.length) return bytes;

    function readResolution(tag, fallback) {
      const count = u16(rootOffset);
      for (let entry = rootOffset + 2, end = entry + count * 12; entry < end; entry += 12) {
        if (u16(entry) !== tag || u16(entry + 2) !== 5 || u32(entry + 4) !== 1) continue;
        const address = u32(entry + 8);
        if (address + 8 > bytes.length || !u32(address + 4)) continue;
        return [u32(address), u32(address + 4)];
      }
      return fallback;
    }

    let resolutionUnit = 2;
    for (let entry = rootOffset + 2, count = u16(rootOffset), end = entry + count * 12; entry < end; entry += 12) {
      if (u16(entry) === 0x0128 && u16(entry + 2) === 3 && u32(entry + 4) === 1) {
        const unit = u16(entry + 8);
        if (unit === 2 || unit === 3) resolutionUnit = unit;
      }
    }
    const [xNumerator, xDenominator] = readResolution(0x011a, [72, 1]);
    const [yNumerator, yDenominator] = readResolution(0x011b, [72, 1]);
    const start = bytes.length + (bytes.length % 2);
    const directorySize = 2 + 6 * 12 + 4;
    const xOffset = start + directorySize;
    const yOffset = xOffset + 8;
    const thumbnailOffset = yOffset + 8;
    const result = new Uint8Array(thumbnailOffset + thumbnail.length);
    result.set(bytes);
    const output = view(result);
    output.setUint32(rootPointer, start, little);
    output.setUint16(start, 6, little);
    const writeEntry = (index, tag, type, value) => {
      const address = start + 2 + index * 12;
      output.setUint16(address, tag, little);
      output.setUint16(address + 2, type, little);
      output.setUint32(address + 4, 1, little);
      if (type === 3) output.setUint16(address + 8, value, little);
      else output.setUint32(address + 8, value, little);
    };
    writeEntry(0, 0x0103, 3, 6);
    writeEntry(1, 0x011a, 5, xOffset);
    writeEntry(2, 0x011b, 5, yOffset);
    writeEntry(3, 0x0128, 3, resolutionUnit);
    writeEntry(4, 0x0201, 4, thumbnailOffset);
    writeEntry(5, 0x0202, 4, thumbnail.length);
    output.setUint32(start + 2 + 6 * 12, 0, little);
    output.setUint32(xOffset, xNumerator, little);
    output.setUint32(xOffset + 4, xDenominator, little);
    output.setUint32(yOffset, yNumerator, little);
    output.setUint32(yOffset + 4, yDenominator, little);
    result.set(thumbnail, thumbnailOffset);
    return result;
  }

  function updateXmp(bytes, width, height, now) {
    const doc = new DOMParser().parseFromString(decoder.decode(bytes).replace(/\0+$/, ''), 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('XMP XML 无效');
    const properties = [
      ['http://ns.adobe.com/tiff/1.0/', { Orientation: 1, ImageWidth: width, ImageLength: height }],
      ['http://ns.adobe.com/exif/1.0/', { PixelXDimension: width, PixelYDimension: height, ColorSpace: 1 }],
      ['http://ns.adobe.com/xap/1.0/', { ModifyDate: now.toISOString(), MetadataDate: now.toISOString(), Thumbnails: null }]
    ];
    for (const [namespace, fields] of properties) {
      for (const [name, value] of Object.entries(fields)) {
        for (const element of doc.getElementsByTagName('*')) {
          if (element.hasAttributeNS(namespace, name)) {
            if (value === null) element.removeAttributeNS(namespace, name);
            else element.getAttributeNodeNS(namespace, name).value = String(value);
          }
        }
        for (const node of Array.from(doc.getElementsByTagNameNS(namespace, name))) {
          if (value === null) node.remove();
          else node.textContent = String(value);
        }
      }
    }
    return encoder.encode(new XMLSerializer().serializeToString(doc));
  }

  function sameRgbProfile(source, output) {
    if (source.length === output.length && startsWith(source, output)) return true;
    function colorTags(bytes) {
      const data = view(bytes);
      if (bytes.length < 132 || fourCC(bytes, 16) !== 'RGB ') return null;
      const count = data.getUint32(128);
      if (count > (bytes.length - 132)/12) return null;
      const tags = new Map();
      for (let index = 0; index < count; index++) {
        const entry = 132 + index*12;
        const start = data.getUint32(entry + 4), size = data.getUint32(entry + 8);
        if (start + size > bytes.length) return null;
        tags.set(fourCC(bytes, entry), bytes.subarray(start, start + size));
      }
      return tags;
    }
    const left = colorTags(source), right = colorTags(output);
    if (!left || !right) return false;
    if ([...left.keys(), ...right.keys()].some(tag => /^(?:[ABDM]2[ABDM]|gamt)/.test(tag))) return false;
    return ['wtpt', 'bkpt', 'chad', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC'].every(tag => {
      const first = left.get(tag), second = right.get(tag);
      if (!first && !second) return ['bkpt', 'chad'].includes(tag);
      return !!first && !!second && first.length === second.length && startsWith(first, second);
    });
  }

  function jpegSegment(marker, payload) {
    if (payload.length > 65533) throw new Error('JPEG 元数据段过长');
    const segment = new Uint8Array(payload.length + 4);
    segment[0] = 0xff;
    segment[1] = marker;
    view(segment).setUint16(2, payload.length + 2);
    segment.set(payload, 4);
    return segment;
  }

  function splitJpeg(bytes) {
    if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) throw new Error('JPEG 头无效');
    const data = view(bytes), markers = [];
    let offset = 2;
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 255) throw new Error('JPEG 段结构无效');
      const start = offset;
      while (offset < bytes.length && bytes[offset] === 255) offset++;
      if (offset >= bytes.length) throw new Error('JPEG 段不完整');
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) return { markers, tail: bytes.subarray(start) };
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        markers.push({ marker, payload: new Uint8Array(0), raw: bytes.subarray(start, offset) });
        continue;
      }
      if (offset + 2 > bytes.length) throw new Error('JPEG 段长度缺失');
      const length = data.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) throw new Error('JPEG 段不完整');
      const end = offset + length;
      markers.push({ marker, payload: bytes.subarray(offset + 2, end), raw: bytes.subarray(start, end) });
      offset = end;
    }
    throw new Error('JPEG 缺少图像数据');
  }

  function outputJpegSize(markers) {
    for (const { marker, payload } of markers) {
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && payload.length >= 5) {
        return { width: view(payload).getUint16(3), height: view(payload).getUint16(1) };
      }
    }
    return null;
  }

  function outputIccProfile(markers) {
    const profiles = [];
    let count = 0;
    for (const { marker, payload } of markers) {
      if (marker !== 0xe2 || !startsWith(payload, iccHeader) || payload.length < iccHeader.length + 2) continue;
      count = payload[iccHeader.length + 1];
      const index = payload[iccHeader.length];
      if (index > 0) profiles[index - 1] = payload.subarray(iccHeader.length + 2);
    }
    if (!count || count > 255 || !Array.from({ length: count }, (_, index) => profiles[index]).every(Boolean)) return null;
    return concat(profiles.slice(0, count));
  }

  function jfifSegment(resolution) {
    const payload = new Uint8Array(14);
    payload.set(jfifHeader, 0);
    payload[5] = 1;
    payload[6] = 1;
    let units = 0, x = 1, y = 1;
    if (resolution && resolution.length >= 9) {
      const density = view(resolution);
      const xPerMetre = density.getUint32(0), yPerMetre = density.getUint32(4);
      if (resolution[8] === 1) {
        units = 1;
        x = Math.max(1, Math.round(xPerMetre * 0.0254));
        y = Math.max(1, Math.round(yPerMetre * 0.0254));
      } else if (resolution[8] === 2) {
        units = 2;
        x = Math.max(1, Math.round(xPerMetre / 100));
        y = Math.max(1, Math.round(yPerMetre / 100));
      } else if (xPerMetre > 0 && yPerMetre > 0) {
        units = 0;
        x = xPerMetre;
        y = yPerMetre;
      }
    }
    payload[7] = units;
    view(payload).setUint16(8, Math.min(65535, x));
    view(payload).setUint16(10, Math.min(65535, y));
    return jpegSegment(0xe0, payload);
  }

  function iccSegments(profile) {
    const max = 65519;
    const count = Math.ceil(profile.length / max);
    if (!profile.length || count > 255) throw new Error('ICC 配置过长');
    const segments = [];
    for (let index = 0; index < count; index++) {
      const part = profile.subarray(index * max, Math.min(profile.length, (index + 1) * max));
      const payload = new Uint8Array(iccHeader.length + 2 + part.length);
      payload.set(iccHeader, 0);
      payload[iccHeader.length] = index + 1;
      payload[iccHeader.length + 1] = count;
      payload.set(part, iccHeader.length + 2);
      segments.push(jpegSegment(0xe2, payload));
    }
    return segments;
  }

  function iptcSegment(iptc) {
    const length = new Uint8Array(4);
    view(length).setUint32(0, iptc.length);
    const block = concat([
      encoder.encode('8BIM'), Uint8Array.of(0x04, 0x04, 0, 0), length, iptc, new Uint8Array(iptc.length & 1)
    ]);
    return jpegSegment(0xed, concat([photoshopHeader, block]));
  }

  function commentSegments(comments) {
    const segments = [];
    for (const comment of comments) {
      if (!comment || !comment.length) continue;
      for (let offset = 0; offset < comment.length; offset += 60000) {
        segments.push(jpegSegment(0xfe, comment.subarray(offset, Math.min(comment.length, offset + 60000))));
      }
    }
    return segments;
  }

  async function inherit(png, originalSrc) {
    const warnings = new Set();
    const metadata = { text: [], comments: [], warnings };
    try {
      const response = await fetch(originalSrc);
      if (!response.ok) throw new Error('无法读取原图');
      await readSource(new Uint8Array(await response.arrayBuffer()), metadata);
    } catch (error) {
      warnings.add('原图部分元数据无法读取');
    }
    const rendered = new Uint8Array(await png.arrayBuffer());
    const chunks = [...pngChunks(rendered)];
    const header = view(chunks[0].data);
    const width = header.getUint32(0), height = header.getUint32(4), now = new Date();
    const additions = [...metadata.text];
    if (metadata.exif) {
      try { additions.push(pngChunk('eXIf', updateExif(metadata.exif, width, height, now))); }
      catch (error) { warnings.add('EXIF 无法写入'); }
    }
    if (metadata.xmp) {
      try { additions.push(addText(xmpKey, updateXmp(metadata.xmp, width, height, now))); }
      catch (error) { warnings.add('XMP 无法写入'); }
    }
    if (metadata.iptc) {
      const hex = Array.from(metadata.iptc, byte => byte.toString(16).padStart(2, '0')).join('');
      const profile = '\nIPTC\n' + metadata.iptc.length + '\n' + hex.match(/.{1,72}/g).join('\n') + '\n';
      additions.push(addText('Raw profile type iptc', encoder.encode(profile)));
    }
    if (metadata.resolution) additions.push(pngChunk('pHYs', metadata.resolution));
    const outputProfile = chunks.find(chunk => chunk.type === 'iCCP');
    let replaceProfile = false;
    if (metadata.icc && outputProfile) {
      try {
        const data = outputProfile.data;
        const canvasProfile = await deflate(data.subarray(data.indexOf(0) + 2), true);
        if (sameRgbProfile(metadata.icc, canvasProfile)) {
          const compressed = await deflate(metadata.icc);
          additions.push(pngChunk('iCCP', concat([encoder.encode('Original ICC\0\0'), compressed])));
          replaceProfile = true;
        }
      } catch (error) { /* The output profile remains intact. */ }
    }
    if (metadata.icc && !replaceProfile) warnings.add('原 ICC 保存在项目原图，PNG 使用导出色彩空间');
    const parts = [pngSignature, chunks[0].raw, ...additions];
    for (const chunk of chunks.slice(1)) {
      if (replaceProfile && chunk.type === 'iCCP') continue;
      if (metadata.resolution && chunk.type === 'pHYs') continue;
      parts.push(chunk.raw);
    }
    return { blob: new Blob(parts, { type: 'image/png' }), warnings: [...warnings] };
  }

  async function inheritJpeg(jpeg, originalSrc, { thumbnail = null, width: providedWidth, height: providedHeight } = {}) {
    const warnings = new Set();
    const metadata = { text: [], comments: [], warnings };
    try {
      const response = await fetch(originalSrc);
      if (!response.ok) throw new Error('无法读取原图');
      await readSource(new Uint8Array(await response.arrayBuffer()), metadata);
    } catch (error) {
      warnings.add('原图部分元数据无法读取');
    }
    const rendered = new Uint8Array(await jpeg.arrayBuffer());
    const { markers, tail } = splitJpeg(rendered);
    const size = outputJpegSize(markers);
    const width = providedWidth || size?.width || 1, height = providedHeight || size?.height || 1, now = new Date();
    const thumbnailBytes = thumbnail ? new Uint8Array(await thumbnail.arrayBuffer()) : null;
    const segments = [jfifSegment(metadata.resolution)];
    if (metadata.exif) {
      try {
        let exif = updateExif(metadata.exif, width, height, now, thumbnailBytes);
        if (exif.length + exifHeader.length > 65533 && thumbnailBytes) {
          warnings.add('缩略图过大未写入 EXIF');
          exif = updateExif(metadata.exif, width, height, now, null);
        }
        if (exif.length + exifHeader.length > 65533) warnings.add('EXIF 过大无法写入 JPG');
        else segments.push(jpegSegment(0xe1, concat([exifHeader, exif])));
      } catch (error) { warnings.add('EXIF 无法写入'); }
    } else if (thumbnailBytes) warnings.add('原图无 EXIF，缩略图未写入 JPG');
    if (metadata.xmp) {
      try {
        const xmp = updateXmp(metadata.xmp, width, height, now);
        if (xmp.length + xmpHeader.length > 65533) warnings.add('XMP 过大无法写入 JPG');
        else segments.push(jpegSegment(0xe1, concat([xmpHeader, xmp])));
      } catch (error) { warnings.add('XMP 无法写入'); }
    }
    if (metadata.iptc) {
      try { segments.push(iptcSegment(metadata.iptc)); }
      catch (error) { warnings.add('IPTC 无法写入'); }
    }
    const canvasIcc = outputIccProfile(markers);
    let replaceIcc = false;
    if (metadata.icc) {
      if (canvasIcc && sameRgbProfile(metadata.icc, canvasIcc)) {
        try {
          segments.push(...iccSegments(metadata.icc));
          replaceIcc = true;
        } catch (error) { warnings.add('原 ICC 无法写入，JPG 使用导出色彩空间'); }
      } else warnings.add('原 ICC 保存在项目原图，JPG 使用导出色彩空间');
    }
    segments.push(...commentSegments(metadata.comments));
    const parts = [jpegStart, ...segments];
    for (const segment of markers) {
      if (segment.marker === 0xe0 && startsWith(segment.payload, jfifHeader)) continue;
      if (segment.marker === 0xe1 &&
          (startsWith(segment.payload, exifHeader) || startsWith(segment.payload, xmpHeader) || startsWith(segment.payload, extendedXmpHeader))) continue;
      if (replaceIcc && segment.marker === 0xe2 && startsWith(segment.payload, iccHeader)) continue;
      if (segment.marker === 0xed && startsWith(segment.payload, photoshopHeader)) continue;
      if (segment.marker === 0xfe) continue;
      parts.push(segment.raw);
    }
    parts.push(tail);
    return { blob: new Blob(parts, { type: 'image/jpeg' }), warnings: [...warnings] };
  }

  async function encodeJpeg(canvas, originalSrc, { quality = .95 } = {}) {
    const width = canvas.width, height = canvas.height;
    const flat = document.createElement('canvas');
    flat.width = width; flat.height = height;
    const ctx = flat.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height);
    ctx.drawImage(canvas, 0, 0);
    const encode = (target, q) => new Promise((resolve, reject) => target.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('无法编码 JPG'));
    }, 'image/jpeg', q));
    const jpeg = await encode(flat, quality);
    const scale = Math.min(1, 160 / Math.max(width, height));
    const thumbnail = document.createElement('canvas');
    thumbnail.width = Math.max(1, Math.round(width * scale));
    thumbnail.height = Math.max(1, Math.round(height * scale));
    const tctx = thumbnail.getContext('2d');
    tctx.fillStyle = '#fff'; tctx.fillRect(0, 0, thumbnail.width, thumbnail.height);
    tctx.imageSmoothingEnabled = true; tctx.imageSmoothingQuality = 'high';
    tctx.drawImage(flat, 0, 0, thumbnail.width, thumbnail.height);
    return inheritJpeg(jpeg, originalSrc, { thumbnail: await encode(thumbnail, .82), width, height });
  }

  globalThis.AIPhotoPngMetadata = { inherit };
  globalThis.AIPhotoImageMetadata = { inheritPng: inherit, inheritJpeg, encodeJpeg };
}());
