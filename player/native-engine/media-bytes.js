function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data || 0);
}

function copyHlsMediaBytes(data) {
  var bytes = toUint8Array(data);
  var copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

function hlsMediaBytesEqual(left, right) {
  if (!left || !right) return false;
  var a = toUint8Array(left);
  var b = toUint8Array(right);
  if (a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concatUint8Arrays(chunks) {
  var length = 0;
  for (var i = 0; i < chunks.length; i++) length += chunks[i].length;
  var out = new Uint8Array(length);
  var offset = 0;
  for (var j = 0; j < chunks.length; j++) {
    out.set(chunks[j], offset);
    offset += chunks[j].length;
  }
  return out;
}

export {
  concatUint8Arrays,
  copyHlsMediaBytes,
  hlsMediaBytesEqual,
  toUint8Array,
};
