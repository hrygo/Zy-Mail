import { paths } from "../../../paths.js";
import { createFileBrowser } from "../services/file-browser.js";

export const DEFAULT_FILE_ROOTS = [
  {
    id: "attachment-parsed",
    label: "邮件附件",
    description: "已提取的附件，可预览图片和文本，其他格式可下载。",
    path: paths.attParsed,
  },
  {
    id: "obsidian-output",
    label: "最新邮件笔记",
    description: "尚未部署的最新邮件分析和摘要。",
    path: paths.obsidianOut,
  },
  {
    id: "obsidian-archive",
    label: "历史邮件笔记",
    description: "已经部署或归档的历史邮件摘要。",
    path: paths.obsidianArchive,
  },
];

const STATUS_BY_CODE = {
  FILE_TOO_LARGE: 413,
  INVALID_PATH: 400,
  NOT_FOUND: 404,
  OUTSIDE_ROOT: 403,
  ROOT_UNAVAILABLE: 404,
  UNKNOWN_ROOT: 404,
  UNSUPPORTED_FILE: 400,
};

const MESSAGE_BY_CODE = {
  FILE_TOO_LARGE: "文本文件超过预览上限，可改为下载。",
  INVALID_PATH: "文件路径无效。",
  NOT_FOUND: "找不到本地文件。",
  OUTSIDE_ROOT: "文件不在允许的目录内。",
  ROOT_UNAVAILABLE: "该目录尚未生成或当前不可用。",
  UNKNOWN_ROOT: "未知的文件目录。",
  UNSUPPORTED_FILE: "该格式不支持页面预览，只能下载。",
  FILE_ERROR: "暂时无法读取本地文件。",
};

export function sendFileError(reply, error) {
  const rawCode = String(error?.code || "FILE_ERROR");
  const code = /^[A-Z0-9_]+$/.test(rawCode) ? rawCode : "FILE_ERROR";
  return reply.code(STATUS_BY_CODE[code] || 400).send({
    code,
    message: MESSAGE_BY_CODE[code] || MESSAGE_BY_CODE.FILE_ERROR,
  });
}

function setDisposition(reply, filename) {
  const encoded = encodeURIComponent(filename).replace(/['()]/g, "");
  reply.header("content-disposition", `attachment; filename*=UTF-8''${encoded}`);
}

export async function fileRoutes(app, { roots = DEFAULT_FILE_ROOTS } = {}) {
  const browser = createFileBrowser({ roots });
  app.get("/api/files/roots", () => ({ roots: browser.listRoots() }));
  app.get("/api/files", (request, reply) => {
    try {
      return browser.browse({ root: request.query.root, path: request.query.path || "" });
    } catch (error) {
      return sendFileError(reply, error);
    }
  });
  app.get("/api/files/content", (request, reply) => {
    try {
      const download = request.query.download === "1" || request.query.download === "true";
      const result = browser.readContent({ root: request.query.root, path: request.query.path || "", download });
      reply.type(result.contentType);
      reply.header("x-content-type-options", "nosniff");
      if (download || result.previewKind === "none") setDisposition(reply, result.filename);
      else reply.header("content-disposition", "inline");
      return reply.send(result.buffer);
    } catch (error) {
      return sendFileError(reply, error);
    }
  });
}
