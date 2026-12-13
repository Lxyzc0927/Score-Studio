/**
 * 零依赖二进制安全 HTTP 请求体解析器（JSON & multipart/form-data）
 * 完整支持中文文件名（RFC 5987 filename*=UTF-8''... 与 UTF-8 filename="..."）及大体积音频/乐谱上传。
 */

export async function readRawBody(req, maxBytes = 100 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`请求体超过大小限制 (${Math.round(maxBytes / (1024 * 1024))} MB)`);
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('请求体不是合法的 JSON 格式');
    err.statusCode = 400;
    throw err;
  }
}

/**
 * 解析 multipart/form-data 请求体
 * 返回 { fields: Record<string, string | string[]>, files: Array<{ fieldName, filename, contentType, buffer }> }
 */
export async function parseMultipartRequest(req, maxBytes = 100 * 1024 * 1024) {
  const contentType = String(req.headers['content-type'] || '');
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    const err = new Error('multipart/form-data 缺少 boundary 参数');
    err.statusCode = 400;
    throw err;
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const raw = await readRawBody(req, maxBytes);
  return parseMultipartBuffer(raw, boundary);
}

export function parseMultipartBuffer(rawBuffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  const fields = {};
  const files = [];

  let pos = rawBuffer.indexOf(delimiter);
  if (pos === -1) {
    return { fields, files };
  }

  while (pos !== -1) {
    pos += delimiter.length;
    // 结束边界 "--"
    if (rawBuffer[pos] === 0x2d && rawBuffer[pos + 1] === 0x2d) {
      break;
    }
    // 跳过边界后的 \r\n
    if (rawBuffer[pos] === 0x0d && rawBuffer[pos + 1] === 0x0a) {
      pos += 2;
    } else if (rawBuffer[pos] === 0x0a) {
      pos += 1;
    }

    const nextDelim = rawBuffer.indexOf(delimiter, pos);
    if (nextDelim === -1) break;

    let partEnd = nextDelim;
    if (rawBuffer[partEnd - 2] === 0x0d && rawBuffer[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (rawBuffer[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const partBuf = rawBuffer.subarray(pos, partEnd);
    const sepIdx = partBuf.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headerText = partBuf.subarray(0, sepIdx).toString('utf8');
      const bodyBuf = partBuf.subarray(sepIdx + 4);

      const headers = {};
      for (const line of headerText.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }

      const disp = headers['content-disposition'] || '';
      const nameMatch = disp.match(/\bname="([^"]+)"/i);
      const fieldName = nameMatch ? nameMatch[1] : '';

      const extFilenameMatch = disp.match(/\bfilename\*=(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
      const plainFilenameMatch = disp.match(/\bfilename="([^"]*)"/i);
      let filename = null;
      if (extFilenameMatch) {
        try {
          filename = decodeURIComponent(extFilenameMatch[1].trim());
        } catch {
          filename = extFilenameMatch[1].trim();
        }
      } else if (plainFilenameMatch) {
        filename = plainFilenameMatch[1];
      }

      if (filename !== null) {
        files.push({
          fieldName,
          filename,
          contentType: headers['content-type'] || 'application/octet-stream',
          buffer: Buffer.from(bodyBuf)
        });
      } else if (fieldName) {
        const val = bodyBuf.toString('utf8');
        if (fieldName in fields) {
          if (Array.isArray(fields[fieldName])) fields[fieldName].push(val);
          else fields[fieldName] = [fields[fieldName], val];
        } else {
          fields[fieldName] = val;
        }
      }
    }

    pos = nextDelim;
  }

  return { fields, files };
}
