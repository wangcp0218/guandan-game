/** Compact synchronous MD5 (RFC 1321) for browser use — WebCrypto's
 * subtle.digest deliberately omits MD5, and a 6-char room-name default is
 * not worth a new dependency. Verified against the classic test vectors:
 * md5('') = d41d8cd98f00b204e9800998ecf8427e, md5('abc') = 900150983cd24fb0d6963f7d28e17f72. */
export function md5Hex(text: string): string {
  const msg = new TextEncoder().encode(text);
  const padded = new Uint8Array((((msg.length + 8) >> 6) + 1) << 6);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = msg.length * 8;
  view.setUint32(padded.length - 8, bitLength >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(bitLength / 0x100000000), true);
  const K = new Uint32Array(64);
  for (let index = 0; index < 64; index++) {
    K[index] = Math.floor(Math.abs(Math.sin(index + 1)) * 2 ** 32);
  }
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const words = new Uint32Array(16);
  for (let chunk = 0; chunk < padded.length; chunk += 64) {
    for (let index = 0; index < 16; index++) {
      words[index] = view.getUint32(chunk + index * 4, true);
    }
    let a = a0, b = b0, c = c0, d = d0;
    for (let index = 0; index < 64; index++) {
      let f: number, g: number;
      if (index < 16) {
        f = (b & c) | (~b & d);
        g = index;
      } else if (index < 32) {
        f = (d & b) | (~d & c);
        g = (5 * index + 1) % 16;
      } else if (index < 48) {
        f = b ^ c ^ d;
        g = (3 * index + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * index) % 16;
      }
      const sum = (f + a + K[index] + words[g]) | 0;
      const shift = S[(index >> 4) * 4 + (index & 3)];
      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const digest = new Uint8Array(16);
  const digestView = new DataView(digest.buffer);
  digestView.setUint32(0, a0, true);
  digestView.setUint32(4, b0, true);
  digestView.setUint32(8, c0, true);
  digestView.setUint32(12, d0, true);
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
