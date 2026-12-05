import { fromBuffer, type Entry, type ZipFile } from "yauzl";

const MAX_ENTRIES = 1000;
const MAX_MANIFEST_CHARS = 24_000;
const MAX_EXPANDED_BYTES = 2 * 1024 * 1024;
const READABLE = /\.(?:txt|md|markdown|csv|json|xml|html?)$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function open(bytes: Uint8Array): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    fromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { lazyEntries: true }, (err, zip) => {
      if (err) reject(err);
      else resolve(zip);
    });
  });
}

async function readEntry(zip: ZipFile, entry: Entry): Promise<string> {
  const source = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) reject(err);
      else resolve(stream);
    });
  });
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  try {
    return utf8.decode(Buffer.concat(chunks)).replaceAll("\0", "").trim();
  } catch {
    return "";
  }
}

export async function extractSharedArchive(bytes: Uint8Array, maxTextChars: number): Promise<{ text: string; truncated: boolean }> {
  const zip = await open(bytes);
  try {
    return await new Promise((resolve, reject) => {
      const names: string[] = [];
      const excerpts: string[] = [];
      let manifestChars = 0;
      let excerptChars = 0;
      let expanded = 0;
      let entries = 0;
      let truncated = false;
      const finish = () => {
        const text = ["ZIP contents", ...names, ...excerpts].join("\n");
        resolve({ text: text.slice(0, maxTextChars), truncated: truncated || text.length > maxTextChars });
      };
      zip.on("error", reject);
      zip.on("end", finish);
      zip.on("entry", (entry: Entry) => {
        if (++entries > MAX_ENTRIES) {
          truncated = true;
          finish();
          return;
        }
        if (entry.fileName.endsWith("/")) {
          zip.readEntry();
          return;
        }
        const name = entry.fileName.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240);
        const line = `- ${name} (${entry.uncompressedSize} bytes)`;
        if (manifestChars + line.length + 1 <= MAX_MANIFEST_CHARS) {
          names.push(line);
          manifestChars += line.length + 1;
        } else {
          truncated = true;
        }
        if (!READABLE.test(name) || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) {
          zip.readEntry();
          return;
        }
        if (expanded + entry.uncompressedSize > MAX_EXPANDED_BYTES || excerptChars >= maxTextChars) {
          truncated = true;
          zip.readEntry();
          return;
        }
        expanded += entry.uncompressedSize;
        void readEntry(zip, entry).then((text) => {
          if (text) {
            const section = `\n${name}\n${text}`;
            const room = maxTextChars - excerptChars;
            excerpts.push(section.slice(0, room));
            excerptChars += section.length;
            truncated ||= section.length > room;
          }
          zip.readEntry();
        }).catch(reject);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}
