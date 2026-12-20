/**
 * Coremail Content-Disposition filename decoding (GBK/latin1 mojibake repair
 * and RFC 2047 encoded words). Pure string work, no I/O.
 */

export function parseContentDispositionFilename(cd) {
  let filename = "attachment";
  const fnUtf8 = cd.match(/filename\*?=(?:UTF-8''|=\?UTF-8\?B\?)([^";\s]+)/i);
  const fnLatin = cd.match(/filename="([^"]+)"/);
  if (fnUtf8) {
    try { filename = decodeURIComponent(fnUtf8[1]); } catch { filename = fnUtf8[1]; }
  } else if (fnLatin) {
    filename = fnLatin[1];
    if (filename.includes("=?")) {
      try {
        filename = filename.replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, charset, enc, payload) => {
          const decodeBytes = (buf) => {
            const normalized = charset.toLowerCase().replace(/[^a-z0-9-]/g, "");
            try {
              if (["gbk", "gb2312", "gb18030"].includes(normalized)) return new TextDecoder("gbk").decode(buf);
            } catch { /* fall through to utf-8 */ }
            return buf.toString("utf-8");
          };
          if (enc.toUpperCase() === "B") return decodeBytes(Buffer.from(payload, "base64"));
          return decodeURIComponent(payload.replace(/_/g, " "));
        });
      } catch { /* keep mojibake; decodeGbFilename may still recover it */ }
    }
  }
  return decodeGbFilename(filename);
}

function decodeGbFilename(value) {
  if (typeof value !== "string" || !/[\u0080-\u00ff]/.test(value)) return value;
  try {
    const decoded = new TextDecoder("gbk").decode(Buffer.from(value, "latin1"));
    if (!decoded.includes("\uFFFD")) return decoded;
  } catch { /* keep original */ }
  return value;
}
