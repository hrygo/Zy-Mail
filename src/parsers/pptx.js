import { runOfficeParserWorker, serveOfficeParserWorker } from "./office-worker.js";
import { inflateOfficeZipEntries } from "./office-zip.js";

const SLIDE_PATH = /^ppt\/slides\/slide\d+\.xml$/i;

function decodeXml(value) {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

async function parseSlides(source) {
  const archive = await inflateOfficeZipEntries(source, (name) => SLIDE_PATH.test(name));
  const slides = Object.keys(archive).sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  const decoder = new TextDecoder();
  const parts = [];
  for (const slide of slides) {
    for (const match of decoder.decode(archive[slide]).matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gi)) {
      parts.push(decodeXml(match[1]));
    }
  }
  return parts.join("\n");
}

export function parse(source) {
  return runOfficeParserWorker(import.meta.url, "PPTX", source);
}

await serveOfficeParserWorker(import.meta.url, parseSlides);
