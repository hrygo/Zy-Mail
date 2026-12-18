import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { MAX_OFFICE_COMPRESSED_BYTES } from "./office-zip.js";

const PARSE_TIMEOUT_MS = 60_000;
const MAX_WORKER_HEAP_MB = 768;

export function runOfficeParserWorker(moduleUrl, format, source) {
  return new Promise((resolve, reject) => {
    let snapshot = source;
    const transferList = [];
    if (source instanceof Uint8Array) {
      if (source.byteLength > MAX_OFFICE_COMPRESSED_BYTES) {
        reject(new Error("Office ZIP compressed file size exceeds 25 MiB"));
        return;
      }
      if (source.buffer instanceof SharedArrayBuffer) {
        reject(new Error(`${format} input must not use shared memory`));
        return;
      }
      // Move a private snapshot to the worker without transferring caller-owned bytes.
      snapshot = Uint8Array.from(source);
      transferList.push(snapshot.buffer);
    }
    const worker = new Worker(new URL(moduleUrl), {
      execArgv: [],
      workerData: { zymailOfficeParser: moduleUrl, format, source: snapshot },
      transferList,
      resourceLimits: { maxOldGenerationSizeMb: MAX_WORKER_HEAP_MB },
    });
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error(`${format} parsing timed out`)), PARSE_TIMEOUT_MS);
    worker.once("message", (result) => {
      if (result?.error) finish(new Error(result.error));
      else finish(null, result.text);
    });
    worker.once("error", () => finish(new Error(`${format} parsing exceeded its resource limit or failed`)));
    worker.once("exit", () => finish(new Error(`${format} parsing worker exited without a result`)));
  });
}

export async function serveOfficeParserWorker(moduleUrl, parse) {
  if (isMainThread || workerData?.zymailOfficeParser !== moduleUrl) return;
  try {
    parentPort.postMessage({ text: await parse(workerData.source) });
  } catch (error) {
    parentPort.postMessage({ error: error?.message || `${workerData.format} parsing failed` });
  } finally {
    parentPort.close();
  }
}
