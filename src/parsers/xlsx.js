import readXlsxFile from "read-excel-file/node";
import { runOfficeParserWorker, serveOfficeParserWorker } from "./office-worker.js";
import { preflightXlsxZip } from "./office-zip.js";

const MAX_TEXT_BYTES = 32 * 1024 * 1024;

async function parseWorkbook(source) {
  const archive = await preflightXlsxZip(source);
  // read-excel-file@9.3.10 halves XML chunkSize whenever Date.now() - startedAt > 7ms
  // without a lower bound; under CPU contention on >8 MiB text nodes chunkSize decays below 1
  // (xml.slice(0, 0.5) === ""), spinning indefinitely. Cell dates use `new Date(...)`
  // rather than `Date.now()`, and wall-clock timeout is enforced by the parent thread.
  const originalNow = Date.now;
  const pinnedNow = originalNow();
  Date.now = () => pinnedNow;
  let sheets;
  try {
    sheets = await readXlsxFile(archive);
  } finally {
    Date.now = originalNow;
  }
  const parts = [];
  let bytes = 0;
  let hasSheet = false;
  const append = (value) => {
    bytes += Buffer.byteLength(value, "utf8");
    if (bytes > MAX_TEXT_BYTES) throw new Error("XLSX extracted text exceeds 32 MiB");
    parts.push(value);
  };
  for (const { sheet, data } of sheets) {
    let hasRow = false;
    for (const row of data) {
      const text = row.map((cell) => String(cell ?? "")).join(",");
      if (!text.trim()) continue;
      if (!hasRow) {
        append(`${hasSheet ? "\n\n" : ""}## Sheet: ${sheet}\n`);
        hasSheet = true;
        hasRow = true;
      } else {
        append("\n");
      }
      append(text);
    }
  }
  return parts.join("");
}

// Dense or sparse spreadsheets can use much more heap than their XML bytes.
// Keep that work and its deadline outside the calling process.
export async function parse(source) {
  const text = await runOfficeParserWorker(import.meta.url, "XLSX", source);
  return { text, parse_complete: true };
}

await serveOfficeParserWorker(import.meta.url, parseWorkbook);
