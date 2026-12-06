import { encode } from "uqr";

/**
 * A QR code for the terminal, two rows per line in half blocks. It sets black
 * on white itself, so it scans on dark and light terminal themes alike.
 */
export function terminalQr(text: string): string {
  const { data } = encode(text, { ecc: "L", border: 2 });
  const lines: string[] = [];
  for (let row = 0; row < data.length; row += 2) {
    let line = "";
    for (let column = 0; column < data[row].length; column++) {
      const top = data[row][column];
      const bottom = data[row + 1]?.[column] ?? false;
      line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    lines.push(`\u001b[30;107m${line}\u001b[0m`);
  }
  return lines.join("\n");
}
