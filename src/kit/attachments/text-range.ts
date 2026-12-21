// Document offsets count Unicode code points, as in the original extraction
// protocol. Do not split an emoji or collect the rest of a large document.
export class TextRange {
  private skipped = 0;
  private count = 0;
  private text = "";
  private more = false;
  constructor(
    private readonly offset: number,
    private readonly limit: number
  ) {}

  append(part: string): boolean {
    let start = 0;
    let end = 0;
    for (const char of part) {
      if (this.skipped < this.offset) {
        this.skipped++;
        start += char.length;
      } else if (this.count === this.limit) {
        this.more = true;
        break;
      } else this.count++;
      end += char.length;
    }
    this.text += part.slice(start, end);
    return !this.more;
  }

  result() {
    return { text: this.text, offset: this.offset, nextOffset: this.more ? this.offset + this.count : null };
  }
}
