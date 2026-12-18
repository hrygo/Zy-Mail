import React, { useEffect, useState } from "react";

import { matchesSearchText } from "../search-text";
import { FileEntry, FileResult, FileRoot } from "../types";
import { UiIcon } from "./ui/SvgIcon";

function previewLabel(entry: FileEntry): string | null {
  if (entry.type === "directory") return null;
  if (entry.previewAvailable === false) return "仅支持下载";
  if (entry.previewKind === "image") return "图片预览";
  if (entry.previewKind === "text") return "可预览";
  return "仅支持下载";
}

export function FilesPanel() {
  const [roots, setRoots] = useState<FileRoot[]>([]);
  const [currentRoot, setCurrentRoot] = useState<string | null>(null);
  const [currentPath, setCurrentPath] = useState("");
  const [result, setResult] = useState<FileResult | null>(null);
  const [message, setMessage] = useState("正在读取受控本地文件…");
  const [loading, setLoading] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [copied, setCopied] = useState(false);

  const loadDirectoryOrFile = (rootId: string, path = "") => {
    setLoading(true);
    fetch(`/api/files?root=${encodeURIComponent(rootId)}&path=${encodeURIComponent(path)}`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "无法读取本地文件");
        return data as FileResult;
      })
      .then((data) => {
        setResult(data);
        setCurrentPath(path);
        setMessage("");
        setLoading(false);
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "无法读取本地文件");
        setLoading(false);
      });
  };

  useEffect(() => {
    fetch("/api/files/roots")
      .then((response) => response.json())
      .then((data: { roots: FileRoot[] }) => {
        setRoots(data.roots);
        const available = data.roots.filter((item) => item.available);
        if (available[0]) {
          setCurrentRoot(available[0].id);
          loadDirectoryOrFile(available[0].id);
        } else {
          setMessage("暂无可用的本地文件。请先完成邮件同步、日报分析或附件提取。");
        }
      })
      .catch(() => setMessage("无法连接本地文件服务，请确认 WebUI 服务仍在运行。"));
  }, []);

  const handleRootClick = (rootId: string) => {
    setCurrentRoot(rootId);
    setCurrentPath("");
    setFileFilter("");
    loadDirectoryOrFile(rootId);
  };
  const pathParts = currentPath ? currentPath.split("/").filter(Boolean) : [];
  const handleBreadcrumbClick = (index: number) => {
    if (!currentRoot) return;
    loadDirectoryOrFile(currentRoot, index === -1 ? "" : pathParts.slice(0, index + 1).join("/"));
  };
  const filteredEntries = result?.type === "directory"
    ? result.entries.filter((entry) => matchesSearchText(entry.name, fileFilter))
    : [];
  const currentRootInfo = roots.find((item) => item.id === currentRoot);
  const handleCopyText = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <section id="local-file-workspace" role="tabpanel" aria-label="受控本地文件工作区" className="controlled-files">
      <header className="controlled-files__header">
        <h2>受控本地文件工作区</h2>
        <p>{currentRootInfo?.description || "这里只显示系统批准目录中的本地文件。"}</p>
        <div role="tablist" aria-label="本地文件目录" className="controlled-files__roots">
          {roots.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === currentRoot}
              aria-controls="local-file-workspace"
              aria-disabled={!item.available}
              disabled={!item.available}
              onClick={() => handleRootClick(item.id)}
              title={item.description}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      <div className="controlled-files__toolbar">
        <nav aria-label="本地文件路径" className="controlled-files__breadcrumbs">
          <button type="button" onClick={() => handleBreadcrumbClick(-1)}>根目录</button>
          {pathParts.map((part, index) => (
            <React.Fragment key={`${part}:${index}`}>
              <span aria-hidden="true">/</span>
              <button type="button" aria-current={index === pathParts.length - 1 ? "page" : undefined} onClick={() => handleBreadcrumbClick(index)}>{part}</button>
            </React.Fragment>
          ))}
        </nav>
        {result?.type === "directory" && <label className="controlled-files__filter">
          <span>筛选文件名</span>
          <input type="search" placeholder="筛选文件名…" value={fileFilter} onChange={(event) => setFileFilter(event.target.value)} />
        </label>}
      </div>

      <div className="controlled-files__content">
        {loading && <p className="controlled-files__message">加载中…</p>}
        {message && <p className="controlled-files__message" data-tone="danger">{message}</p>}

        {result?.type === "directory" && (filteredEntries.length ? (
          <div className="controlled-files__entries" role="list">
            {filteredEntries.map((entry) => (
              <button key={entry.path} type="button" role="listitem" className="controlled-files__entry" onClick={() => loadDirectoryOrFile(currentRoot || "", entry.path)}>
                <span className="controlled-files__entry-name">
                  <UiIcon name={entry.type === "directory" ? "folder" : entry.previewKind === "image" ? "image" : "file-text"} size={14} />
                  <span>{entry.name}</span>
                </span>
                <span className="controlled-files__entry-meta">
                  {previewLabel(entry) && <small data-tone={entry.previewAvailable === false || entry.previewKind === "none" ? "warning" : "success"}>{previewLabel(entry)}</small>}
                  {entry.size !== undefined && <small>{(entry.size / 1024).toFixed(1)} KB</small>}
                </span>
              </button>
            ))}
          </div>
        ) : <p className="controlled-files__empty">{fileFilter ? "没有匹配的文件，请清除筛选或换个关键词。" : "当前目录暂时没有文件，可以切换上方目录或先运行邮件同步、附件提取。"}</p>)}

        {result?.type === "file" && <article className="controlled-files__preview">
          <header className="controlled-files__preview-header">
            <span>文件大小：{(result.size / 1024).toFixed(1)} KB</span>
            <div className="controlled-files__preview-actions">
              {result.previewKind === "text" && result.content !== undefined && <button type="button" onClick={() => handleCopyText(result.content || "")}>{copied ? "已复制内容" : "复制全部"}</button>}
              {result.downloadable && result.downloadUrl && <a href={result.downloadUrl} download>下载文件</a>}
            </div>
          </header>
          {result.previewKind === "text" && result.previewAvailable !== false && result.content !== undefined && <pre className="controlled-files__text">{result.content}</pre>}
          {result.previewKind === "image" && result.contentUrl && <img className="controlled-files__image" src={result.contentUrl} alt={result.path} />}
          {result.previewKind === "text" && result.previewAvailable === false && <p className="controlled-files__message">文本文件超过页面预览上限，请使用“下载文件”。</p>}
          {result.previewKind === "none" && <p className="controlled-files__message">此格式不支持页面预览，请使用“下载文件”。</p>}
        </article>}
      </div>
    </section>
  );
}
