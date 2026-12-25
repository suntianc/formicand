// Adapted from Paseo 41b6cfdc jsonl-frame-decoder.ts (Apache-2.0,
// Copyright (c) 2025-present Mohamed Boudra).
const lineLimit = 128 * 1024 * 1024;

// Split on LF only. A multibyte code point may span buffers, and U+2028 and
// U+2029 are legal in JSON strings. Bound even an unterminated line before decoding.
export class ProviderLineReader {
  constructor(private readonly protocolError: () => Error) {}
  private parts: Buffer[] = [];
  private bytes = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  write(buffer: Buffer, receive: (value: unknown) => void) {
    let start = 0;
    while (start < buffer.byteLength) {
      const newline = buffer.indexOf(10, start);
      const end = newline === -1 ? buffer.byteLength : newline;
      this.bytes += end - start;
      if (this.bytes > lineLimit) throw this.protocolError();
      if (end > start) this.parts.push(buffer.subarray(start, end));
      if (newline === -1) return;
      const line = this.decoder.decode(Buffer.concat(this.parts, this.bytes));
      this.parts = [];
      this.bytes = 0;
      if (line.trim()) receive(JSON.parse(line));
      start = newline + 1;
    }
  }
}
