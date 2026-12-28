import { Fragment, type ReactNode } from "react";

// Knowledge bodies are written as Markdown by the capture SOP: a `**label**` line per section,
// paragraphs, and the occasional bullet list. Rendering the source verbatim inside a <pre> left
// every `**` visible, which reads as a broken page. This is a deliberately small renderer for
// that subset — no raw HTML, no dependencies, and anything unrecognized stays literal text.
const INLINE_TOKEN = /(\*\*[^*]+\*\*|`[^`]+`)/g;
const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const FENCE = /^\s*```/;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return text
    .split(INLINE_TOKEN)
    .filter((part) => part !== "")
    .map((part, index) => {
      const key = `${keyPrefix}-${index}`;
      if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) {
        return <strong key={key}>{part.slice(2, -2)}</strong>;
      }
      if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
        return <code key={key}>{part.slice(1, -1)}</code>;
      }
      return <Fragment key={key}>{part}</Fragment>;
    });
}

export function renderKnowledgeMarkdown(markdown: string): ReactNode {
  const lines = markdown.replace(/\r\n?/g, "\n").trim().split("\n");
  if (lines.length === 1 && lines[0] === "") return null;

  const blocks: ReactNode[] = [];
  let cursor = 0;
  let blockIndex = 0;

  while (cursor < lines.length) {
    const line = lines[cursor];
    if (!line.trim()) {
      cursor += 1;
      continue;
    }

    if (FENCE.test(line)) {
      const codeLines: string[] = [];
      cursor += 1;
      while (cursor < lines.length && !FENCE.test(lines[cursor])) {
        codeLines.push(lines[cursor]);
        cursor += 1;
      }
      if (cursor < lines.length && FENCE.test(lines[cursor])) {
        cursor += 1;
      }
      blocks.push(
        <pre key={`code-${blockIndex}`}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      blockIndex += 1;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const key = `heading-${blockIndex}`;
      blocks.push(<h4 key={key}>{renderInline(heading[1], key)}</h4>);
      blockIndex += 1;
      cursor += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      const quoteLines: string[] = [];
      while (cursor < lines.length) {
        const match = QUOTE.exec(lines[cursor]);
        if (!match) break;
        quoteLines.push(match[1]);
        cursor += 1;
      }
      const key = `quote-${blockIndex}`;
      const content: ReactNode[] = [];
      quoteLines.forEach((text, index) => {
        if (index > 0) content.push(<br key={`${key}-br-${index}`} />);
        content.push(<Fragment key={`${key}-text-${index}`}>{renderInline(text, `${key}-${index}`)}</Fragment>);
      });
      blocks.push(
        <blockquote key={key}>
          <p>{content}</p>
        </blockquote>,
      );
      blockIndex += 1;
      continue;
    }

    const ordered = ORDERED.test(line);
    if (ordered || BULLET.test(line)) {
      const items: ReactNode[] = [];
      while (cursor < lines.length) {
        const match = (ordered ? ORDERED : BULLET).exec(lines[cursor]);
        if (!match) break;
        const key = `item-${blockIndex}-${items.length}`;
        items.push(<li key={key}>{renderInline(match[1], key)}</li>);
        cursor += 1;
      }
      blocks.push(ordered ? <ol key={`list-${blockIndex}`}>{items}</ol> : <ul key={`list-${blockIndex}`}>{items}</ul>);
      blockIndex += 1;
      continue;
    }

    const paragraph: string[] = [];
    while (
      cursor < lines.length &&
      lines[cursor].trim() &&
      !FENCE.test(lines[cursor]) &&
      !HEADING.test(lines[cursor]) &&
      !QUOTE.test(lines[cursor]) &&
      !BULLET.test(lines[cursor]) &&
      !ORDERED.test(lines[cursor])
    ) {
      paragraph.push(lines[cursor]);
      cursor += 1;
    }
    const key = `paragraph-${blockIndex}`;
    const content: ReactNode[] = [];
    paragraph.forEach((text, index) => {
      if (index > 0) content.push(<br key={`${key}-br-${index}`} />);
      content.push(<Fragment key={`${key}-text-${index}`}>{renderInline(text, `${key}-${index}`)}</Fragment>);
    });
    blocks.push(<p key={key}>{content}</p>);
    blockIndex += 1;
  }

  return blocks;
}
