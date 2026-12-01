// Blackmagic Videohub Ethernet Protocol (TCP 9990, text). Source: Blackmagic "Videohub Ethernet Protocol" developer
// information v2.3 (documents.blackmagicdesign.com/DeveloperManuals/VideohubEthernetProtocol.pdf):
// blocks = an all-caps header ending in ":" + lines, terminated by a blank line; ports are 0-based; unknown blocks and
// unknown lines must be ignored; ACK / NAK answer each client block; "PING:" is a no-op that gets an ACK.

export interface Block { header: string; lines: string[] }

/** Streaming splitter: feed raw TCP text, get complete blocks. Accepts \n, \r\n and \r line endings. */
export class BlockParser {
  private buf = "";
  private cur: Block | null = null;
  feed(chunk: string): Block[] {
    this.buf += chunk;
    const out: Block[] = [];
    const parts = this.buf.split(/\r\n|\n|\r/);
    this.buf = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") { if (this.cur) { out.push(this.cur); this.cur = null; } continue; }
      if (!this.cur) {
        // ACK / NAK are single-line blocks without a colon
        if (line === "ACK" || line === "NAK") { this.cur = { header: line, lines: [] }; continue; }
        const m = /^([A-Z0-9 _]+):\s*$/.exec(line);
        this.cur = { header: m ? m[1] : line.replace(/:$/, ""), lines: [] };
        continue;
      }
      this.cur.lines.push(line);
    }
    return out;
  }
  reset() { this.buf = ""; this.cur = null; }
}

export const block = (header: string, lines: string[] = []) => `${header}:\n${lines.map((l) => l + "\n").join("")}\n`;

/** "7 2" → [7, "2"]; "0 VTR 1" → [0, "VTR 1"] (labels may contain spaces). */
export function indexed(line: string): [number, string] | null {
  const m = /^(\d+) ?(.*)$/.exec(line);
  return m ? [Number(m[1]), m[2]] : null;
}
/** "Model name: Smart Videohub" → ["Model name", "Smart Videohub"] */
export function field(line: string): [string, string] | null {
  const i = line.indexOf(":"); return i < 0 ? null : [line.slice(0, i).trim(), line.slice(i + 1).trim()];
}

/** Lock characters: O = owned by this client, L = locked by another client, U = unlocked; F (send only) = force unlock. */
export type LockState = "O" | "L" | "U";
/** Label text cannot contain a line break (it would end the line / block). */
export const cleanLabel = (s: string) => String(s).replace(/[\r\n]+/g, " ").trim();
