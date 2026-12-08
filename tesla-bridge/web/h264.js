// H.264 Annex B helpers shared by both decoding paths.

// Returns [{type, data}] for each NAL unit (data excludes the start code).
export function splitNalUnits(buf) {
  const out = [];
  const n = buf.length;
  let i = 0;
  let start = -1;
  while (i + 3 <= n) {
    let sc = 0;
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) sc = 3;
      else if (i + 4 <= n && buf[i + 2] === 0 && buf[i + 3] === 1) sc = 4;
    }
    if (sc) {
      if (start >= 0) out.push(buf.subarray(start, i));
      start = i + sc;
      i += sc;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < n) out.push(buf.subarray(start, n));
  return out.map((data) => ({ type: data[0] & 0x1f, data }));
}

export function findSpsPps(config) {
  let sps = null, pps = null;
  for (const nal of splitNalUnits(config)) {
    if (nal.type === 7 && !sps) sps = nal.data;
    else if (nal.type === 8 && !pps) pps = nal.data;
  }
  return { sps, pps };
}

// RFC 6381 codec string, e.g. "avc1.42c01f", from SPS bytes 1..3.
export function codecString(sps) {
  const hex = (b) => b.toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

export function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
