import { runOfficeParserWorker, serveOfficeParserWorker } from "./office-worker.js";
import { openOfficeZipForReading } from "./office-zip.js";

async function parseDocument(source) {
  // Mammoth resolves OPC relationships against its file adapter and reads
  // only the parts needed for raw text, whatever their filename extension.
  const file = await openOfficeZipForReading(source);
  const { default: mammoth } = await import("mammoth");
  const { value } = await mammoth.extractRawText({ file });
  return value || "";
}

export function parse(source) {
  return runOfficeParserWorker(import.meta.url, "DOCX", source);
}

await serveOfficeParserWorker(import.meta.url, parseDocument);
