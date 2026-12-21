export function parseMarkdownBlocks(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];

  const lines = normalized.split("\n");
  const blocks = [];
  let sectionIndex = 0;

  let mode = "idle";
  let fenceChar = "";
  let fenceLen = 0;
  let codeLang = "";
  let buf = [];
  let listOrdered = false;

  const flush = () => {
    if (mode === "code") {
      blocks.push({ type: "code", lang: codeLang, text: buf.join("\n") });
    } else if (mode === "paragraph") {
      blocks.push({ type: "paragraph", text: buf.join(" ") });
    } else if (mode === "blockquote") {
      blocks.push({ type: "blockquote", text: buf.join("\n") });
    } else if (mode === "list") {
      blocks.push({ type: "list", ordered: listOrdered, items: buf });
    }
    mode = "idle";
    fenceChar = "";
    fenceLen = 0;
    codeLang = "";
    buf = [];
  };

  for (const line of lines) {
    if (mode === "code") {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        flush();
      } else {
        buf.push(line);
      }
      continue;
    }

    if (/^\s*$/.test(line)) {
      flush();
      continue;
    }

    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch && !(fenceMatch[1][0] === "`" && fenceMatch[2].includes("`"))) {
      flush();
      mode = "code";
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      codeLang = fenceMatch[2].trim().split(/\s+/)[0] || "";
      continue;
    }

    const headingMatch = /^ {0,3}(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      flush();
      const level = headingMatch[1].length;
      const id = level === 2 ? `sec-${sectionIndex++}` : null;
      blocks.push({ type: "heading", level, id, text: headingMatch[2].trim() });
      continue;
    }

    if (/^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      flush();
      blocks.push({ type: "hr" });
      continue;
    }

    const quoteMatch = /^ {0,3}>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      if (mode !== "blockquote") {
        flush();
        mode = "blockquote";
      }
      buf.push(quoteMatch[1]);
      continue;
    }

    const ulMatch = /^ {0,3}[-*+]\s+(.*)$/.exec(line);
    if (ulMatch) {
      if (mode !== "list" || listOrdered) {
        flush();
        mode = "list";
        listOrdered = false;
      }
      buf.push(ulMatch[1]);
      continue;
    }

    const olMatch = /^ {0,3}\d+\.\s+(.*)$/.exec(line);
    if (olMatch) {
      if (mode !== "list" || !listOrdered) {
        flush();
        mode = "list";
        listOrdered = true;
      }
      buf.push(olMatch[1]);
      continue;
    }

    if (mode === "list" && /^\s{2,}\S/.test(line) && buf.length > 0) {
      buf[buf.length - 1] += ` ${line.trim()}`;
      continue;
    }

    if (mode !== "paragraph") {
      flush();
      mode = "paragraph";
    }
    buf.push(line.trim());
  }

  flush();
  return blocks;
}

export function extractMarkdownOutline(text) {
  const blocks = parseMarkdownBlocks(text);
  let title = "";
  const sections = [];

  for (const block of blocks) {
    if (block.type !== "heading") continue;
    if (block.level === 1 && !title) {
      title = block.text;
    } else if (block.level === 2) {
      sections.push({ id: block.id, title: block.text });
    }
  }

  return { title, sections };
}

function appendCodeOrText(parent, text, doc) {
  const re = /`([^`\n]+)`/g;
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      parent.appendChild(doc.createTextNode(text.slice(last, match.index)));
    }
    const code = doc.createElement("code");
    code.className = "md-code-inline";
    code.appendChild(doc.createTextNode(match[1]));
    parent.appendChild(code);
    last = re.lastIndex;
  }
  if (last < text.length) {
    parent.appendChild(doc.createTextNode(text.slice(last)));
  }
}

function appendInlineNodes(parent, text, doc) {
  const re = /`([^`\n]+)`|\*\*(.+?)\*\*/g;
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      parent.appendChild(doc.createTextNode(text.slice(last, match.index)));
    }
    if (match[1] !== undefined) {
      const code = doc.createElement("code");
      code.className = "md-code-inline";
      code.appendChild(doc.createTextNode(match[1]));
      parent.appendChild(code);
    } else {
      const strong = doc.createElement("strong");
      appendCodeOrText(strong, match[2], doc);
      parent.appendChild(strong);
    }
    last = re.lastIndex;
  }
  if (last < text.length) {
    parent.appendChild(doc.createTextNode(text.slice(last)));
  }
}

export function renderMarkdownNodes(text, doc = globalThis.document) {
  const blocks = parseMarkdownBlocks(text);
  const nodes = [];

  for (const block of blocks) {
    if (block.type === "heading") {
      const el = doc.createElement(`h${block.level}`);
      el.className = `md-h${block.level}`;
      if (block.id) {
        el.id = block.id;
        el.setAttribute("id", block.id);
        el.setAttribute("data-section-id", block.id);
      }
      appendInlineNodes(el, block.text, doc);
      nodes.push(el);
    } else if (block.type === "paragraph") {
      const p = doc.createElement("p");
      p.className = "md-p";
      appendInlineNodes(p, block.text, doc);
      nodes.push(p);
    } else if (block.type === "blockquote") {
      const bq = doc.createElement("blockquote");
      bq.className = "md-quote";
      appendInlineNodes(bq, block.text, doc);
      nodes.push(bq);
    } else if (block.type === "hr") {
      const hr = doc.createElement("hr");
      hr.className = "md-hr";
      nodes.push(hr);
    } else if (block.type === "list") {
      const list = doc.createElement(block.ordered ? "ol" : "ul");
      list.className = block.ordered ? "md-list md-olist" : "md-list";
      for (const item of block.items) {
        const li = doc.createElement("li");
        appendInlineNodes(li, item, doc);
        list.appendChild(li);
      }
      nodes.push(list);
    } else if (block.type === "code") {
      const pre = doc.createElement("pre");
      pre.className = "md-code-block";
      if (block.lang) {
        pre.setAttribute("data-lang", block.lang);
      }
      const code = doc.createElement("code");
      code.appendChild(doc.createTextNode(block.text));
      pre.appendChild(code);
      nodes.push(pre);
    }
  }

  return nodes;
}
