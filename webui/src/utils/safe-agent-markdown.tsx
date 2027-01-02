import React, { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { marked, type Token, type Tokens } from "marked";
import { copyPromptToClipboard } from "../agent-handoff";

const ALLOWED_LINK_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

export function sanitizeAgentLinkHref(rawHref: string | null | undefined): string | null {
  if (typeof rawHref !== "string") return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Deterministic reply draft text extraction (07 §8.2):
 * If a fenced ```mail-reply code block exists, extract the inner text of the
 * first such block; otherwise return the full assistant Markdown trimmed.
 */
export function extractMailReplyDraftText(markdown: string): string {
  const source = typeof markdown === "string" ? markdown : "";
  if (!source.trim()) return "";
  try {
    const tokens = marked.lexer(source, { gfm: true, breaks: true });
    const findMailReply = (list: Token[]): string | null => {
      for (const token of list) {
        if (token.type === "code") {
          const codeToken = token as Tokens.Code;
          const lang = (codeToken.lang || "").trim().toLowerCase().split(/\s+/)[0];
          if (lang === "mail-reply") {
            const trimmed = codeToken.text.trim();
            if (trimmed) return trimmed;
          }
        }
        if ("tokens" in token && Array.isArray(token.tokens)) {
          const nested = findMailReply(token.tokens);
          if (nested !== null) return nested;
        }
        if (token.type === "list") {
          const listToken = token as Tokens.List;
          for (const item of listToken.items) {
            if (Array.isArray(item.tokens)) {
              const nested = findMailReply(item.tokens);
              if (nested !== null) return nested;
            }
          }
        }
      }
      return null;
    };
    const extracted = findMailReply(tokens);
    if (extracted !== null) return extracted;
  } catch {
    // Fall back to full markdown text below.
  }
  return source.trim();
}

function CopyableCodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    const ok = await copyPromptToClipboard(code);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  const displayLang = (lang || "").trim();

  return (
    <div className="agent-md__code-block">
      <div className="agent-md__code-header">
        <span className="agent-md__code-lang">{displayLang || "text"}</span>
        <button
          type="button"
          className="btn btn-xs btn-ghost agent-md__copy-btn"
          onClick={() => void handleCopy()}
        >
          {copied ? "已复制" : "复制代码"}
        </button>
      </div>
      <pre className="agent-md__pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const MAX_AST_DEPTH = 24;
const NUMERIC_CHAR_REF_RE = /&#(?:\d{1,7}|[xX][0-9a-fA-F]{1,6});/;

function decodeNumericCharRefs(raw: string): string {
  return raw.replace(/&#(?:\d{1,7}|[xX][0-9a-fA-F]{1,6});/g, (entity) => {
    const isHex = entity[2] === "x" || entity[2] === "X";
    const digits = entity.slice(isHex ? 3 : 2, -1);
    const codePoint = Number.parseInt(digits, isHex ? 16 : 10);
    if (
      !Number.isFinite(codePoint)
      || codePoint === 0
      || codePoint > 0x10ffff
      || (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return "\uFFFD";
    }
    return String.fromCodePoint(codePoint);
  });
}

function renderInlineTokens(tokens: Token[] | undefined, keyPrefix: string, depth = 0): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  if (depth > MAX_AST_DEPTH) {
    return tokens.map((token, index) => (
      <Fragment key={`${keyPrefix}-d-${index}`}>
        {"raw" in token && typeof token.raw === "string" ? token.raw : ""}
      </Fragment>
    ));
  }
  const nodes: ReactNode[] = [];

  tokens.forEach((token, index) => {
    const key = `${keyPrefix}-i-${index}`;
    switch (token.type) {
      case "text": {
        const textToken = token as Tokens.Text;
        if (Array.isArray(textToken.tokens) && textToken.tokens.length > 0) {
          nodes.push(<Fragment key={key}>{renderInlineTokens(textToken.tokens, key, depth + 1)}</Fragment>);
        } else {
          const textValue = !textToken.escaped
            && typeof textToken.raw === "string"
            && NUMERIC_CHAR_REF_RE.test(textToken.raw)
            ? decodeNumericCharRefs(textToken.raw)
            : textToken.text;
          nodes.push(<Fragment key={key}>{textValue}</Fragment>);
        }
        break;
      }
      case "strong": {
        const strongToken = token as Tokens.Strong;
        nodes.push(
          <strong key={key}>
            {strongToken.tokens ? renderInlineTokens(strongToken.tokens, key, depth + 1) : strongToken.text}
          </strong>,
        );
        break;
      }
      case "em": {
        const emToken = token as Tokens.Em;
        nodes.push(
          <em key={key}>
            {emToken.tokens ? renderInlineTokens(emToken.tokens, key, depth + 1) : emToken.text}
          </em>,
        );
        break;
      }
      case "del": {
        const delToken = token as Tokens.Del;
        nodes.push(
          <del key={key}>
            {delToken.tokens ? renderInlineTokens(delToken.tokens, key, depth + 1) : delToken.text}
          </del>,
        );
        break;
      }
      case "codespan": {
        const codeToken = token as Tokens.Codespan;
        nodes.push(
          <code key={key} className="agent-md__codespan">
            {codeToken.text}
          </code>,
        );
        break;
      }
      case "br":
        nodes.push(<br key={key} />);
        break;
      case "escape": {
        const escapeToken = token as Tokens.Escape;
        nodes.push(<Fragment key={key}>{escapeToken.text}</Fragment>);
        break;
      }
      case "link": {
        const linkToken = token as Tokens.Link;
        const safeHref = sanitizeAgentLinkHref(linkToken.href);
        const children = linkToken.tokens
          ? renderInlineTokens(linkToken.tokens, key, depth + 1)
          : linkToken.text;
        if (safeHref) {
          nodes.push(
            <a
              key={key}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className="agent-md__link"
              title={linkToken.title || undefined}
            >
              {children}
            </a>,
          );
        } else {
          nodes.push(
            <span key={key} className="agent-md__blocked-link">
              {children}
            </span>,
          );
        }
        break;
      }
      case "image": {
        // Never render <img> for remote/external images (blocks tracking pixels & data exfiltration).
        const imgToken = token as Tokens.Image;
        const altLabel = (imgToken.text || "").trim() || "外部图片";
        nodes.push(
          <span key={key} className="agent-md__image-placeholder">
            [图片：{altLabel}]
          </span>,
        );
        break;
      }
      case "html": {
        const htmlToken = token as Tokens.HTML | Tokens.Tag;
        nodes.push(<Fragment key={key}>{htmlToken.raw}</Fragment>);
        break;
      }
      case "checkbox":
        // Handled at list_item level.
        break;
      default: {
        if ("raw" in token && typeof token.raw === "string") {
          nodes.push(<Fragment key={key}>{token.raw}</Fragment>);
        }
        break;
      }
    }
  });

  return nodes;
}

function getAlignClass(align: "center" | "left" | "right" | null | undefined): string {
  if (align === "center") return "agent-md__cell--center";
  if (align === "right") return "agent-md__cell--right";
  return "agent-md__cell--left";
}

function renderBlockTokens(tokens: Token[], keyPrefix: string, depth = 0): ReactNode[] {
  if (depth > MAX_AST_DEPTH) {
    return tokens.map((token, index) => (
      <Fragment key={`${keyPrefix}-d-${index}`}>
        {"raw" in token && typeof token.raw === "string" ? token.raw : ""}
      </Fragment>
    ));
  }
  const nodes: ReactNode[] = [];

  tokens.forEach((token, index) => {
    const key = `${keyPrefix}-b-${index}`;
    switch (token.type) {
      case "space":
      case "def":
        break;
      case "heading": {
        const headingToken = token as Tokens.Heading;
        const children = headingToken.tokens
          ? renderInlineTokens(headingToken.tokens, key, depth + 1)
          : headingToken.text;
        const level = Math.min(6, Math.max(3, headingToken.depth + 2));
        if (level === 3) {
          nodes.push(<h3 key={key} className="agent-md__h3">{children}</h3>);
        } else if (level === 4) {
          nodes.push(<h4 key={key} className="agent-md__h4">{children}</h4>);
        } else if (level === 5) {
          nodes.push(<h5 key={key} className="agent-md__h5">{children}</h5>);
        } else {
          nodes.push(<h6 key={key} className="agent-md__h6">{children}</h6>);
        }
        break;
      }
      case "paragraph": {
        const pToken = token as Tokens.Paragraph;
        nodes.push(
          <p key={key} className="agent-md__p">
            {pToken.tokens ? renderInlineTokens(pToken.tokens, key, depth + 1) : pToken.text}
          </p>,
        );
        break;
      }
      case "blockquote": {
        const bqToken = token as Tokens.Blockquote;
        nodes.push(
          <blockquote key={key} className="agent-md__blockquote">
            {renderBlockTokens(bqToken.tokens || [], key, depth + 1)}
          </blockquote>,
        );
        break;
      }
      case "code": {
        const codeToken = token as Tokens.Code;
        nodes.push(
          <CopyableCodeBlock
            key={key}
            code={codeToken.text}
            lang={codeToken.lang}
          />,
        );
        break;
      }
      case "hr":
        nodes.push(<hr key={key} className="agent-md__hr" />);
        break;
      case "list": {
        const listToken = token as Tokens.List;
        const items = listToken.items.map((item, itemIdx) => {
          const itemKey = `${key}-li-${itemIdx}`;
          const itemTokens = (item.tokens || []).filter((child) => child.type !== "checkbox");
          const renderedChildren = itemTokens.map((child, childIdx) => {
            const childKey = `${itemKey}-c-${childIdx}`;
            if (child.type === "text") {
              const textChild = child as Tokens.Text;
              return (
                <Fragment key={childKey}>
                  {textChild.tokens
                    ? renderInlineTokens(textChild.tokens, childKey, depth + 1)
                    : textChild.text}
                </Fragment>
              );
            }
            return <Fragment key={childKey}>{renderBlockTokens([child], childKey, depth + 1)}</Fragment>;
          });

          return (
            <li
              key={itemKey}
              className={item.task ? "agent-md__list-item agent-md__list-item--task" : "agent-md__list-item"}
            >
              {item.task && (
                <input
                  type="checkbox"
                  checked={Boolean(item.checked)}
                  readOnly
                  disabled
                  aria-label="任务项"
                  className="agent-md__checkbox"
                />
              )}
              <span className="agent-md__list-content">{renderedChildren}</span>
            </li>
          );
        });
        if (listToken.ordered) {
          const startNum = typeof listToken.start === "number" && listToken.start !== 1
            ? listToken.start
            : undefined;
          nodes.push(
            <ol key={key} start={startNum} className="agent-md__list agent-md__list--ordered">
              {items}
            </ol>,
          );
        } else {
          nodes.push(
            <ul key={key} className="agent-md__list">
              {items}
            </ul>,
          );
        }
        break;
      }
      case "table": {
        const tableToken = token as Tokens.Table;
        nodes.push(
          <div key={key} className="agent-md__table-wrap">
            <table className="agent-md__table">
              <thead>
                <tr>
                  {tableToken.header.map((cell, cellIdx) => (
                    <th
                      key={`${key}-th-${cellIdx}`}
                      className={`agent-md__th ${getAlignClass(tableToken.align[cellIdx])}`}
                    >
                      {cell.tokens ? renderInlineTokens(cell.tokens, `${key}-th-${cellIdx}`, depth + 1) : cell.text}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableToken.rows.map((row, rowIdx) => (
                  <tr key={`${key}-tr-${rowIdx}`}>
                    {row.map((cell, cellIdx) => (
                      <td
                        key={`${key}-td-${rowIdx}-${cellIdx}`}
                        className={`agent-md__td ${getAlignClass(tableToken.align[cellIdx])}`}
                      >
                        {cell.tokens
                          ? renderInlineTokens(cell.tokens, `${key}-td-${rowIdx}-${cellIdx}`, depth + 1)
                          : cell.text}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      }
      case "html": {
        // Escape all raw HTML blocks as literal text.
        const htmlToken = token as Tokens.HTML;
        nodes.push(
          <p key={key} className="agent-md__p agent-md__raw-html">
            {htmlToken.raw}
          </p>,
        );
        break;
      }
      case "text": {
        const textToken = token as Tokens.Text;
        nodes.push(
          <p key={key} className="agent-md__p">
            {textToken.tokens ? renderInlineTokens(textToken.tokens, key, depth + 1) : textToken.text}
          </p>,
        );
        break;
      }
      default: {
        if ("raw" in token && typeof token.raw === "string" && token.raw.trim()) {
          nodes.push(
            <p key={key} className="agent-md__p">
              {token.raw}
            </p>,
          );
        }
        break;
      }
    }
  });

  return nodes;
}

export interface SafeAgentMarkdownProps {
  markdown: string;
  className?: string;
}

/**
 * Pure-React AST Markdown renderer built on `marked.lexer()`.
 * Zero `dangerouslySetInnerHTML`, zero remote image fetches, allowlisted link protocols only.
 */
export const SafeAgentMarkdown = React.memo(function SafeAgentMarkdown({
  markdown,
  className,
}: SafeAgentMarkdownProps) {
  const source = typeof markdown === "string" ? markdown : "";
  const lexResult = useMemo<{ ok: true; tokens: Token[] } | { ok: false }>(() => {
    if (!source.trim()) return { ok: true, tokens: [] };
    try {
      return { ok: true, tokens: marked.lexer(source, { gfm: true, breaks: true, silent: true }) };
    } catch {
      return { ok: false };
    }
  }, [source]);
  if (!source.trim()) return null;
  if (!lexResult.ok) {
    return (
      <div className={className ? `agent-md ${className}` : "agent-md"}>
        <pre className="agent-markdown__fallback">{source}</pre>
      </div>
    );
  }
  return (
    <div className={className ? `agent-md ${className}` : "agent-md"}>
      {renderBlockTokens(lexResult.tokens, "root")}
    </div>
  );
});
