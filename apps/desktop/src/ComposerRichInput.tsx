import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import "./composerCommands.css";
import { Badge } from "./ui";
import type { SkillInfo } from "./protocol";
import {
  type Editor,
  Extension,
  type JSONContent,
  Node as TiptapNode,
  mergeAttributes,
  nodeInputRule,
} from "@tiptap/core";
import CodeBlock from "@tiptap/extension-code-block";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import {
  Table,
  TableCell,
  TableHeader,
  TableRow,
} from "@tiptap/extension-table";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode, ResolvedPos } from "@tiptap/pm/model";
import { AllSelection, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { invoke } from "@tauri-apps/api/core";
import { native } from "./api";
import { composerTrigger } from "./composerActions";
import { dragHasFiles } from "./fileDrag";
import {
  type CommandPillIconKind,
  type ComposerCommandTokenMeta,
  isTableHeaderPair,
  parseInlineMarkdown,
  parseMarkdownToDoc,
  resolveDocPosFromMarkdownOffset,
  serializeDocWithSelection,
  splitTableRowRaw,
} from "./composerMarkdown";
import type {
  InlineReferenceInputHandle,
  InlineSelection,
} from "./InlineReferenceInput";
import type { ComposerReference } from "./pasteAttachments";
import { referenceKind } from "./referenceMessage";

// jsdom does not implement Range client-rect geometry expected by ProseMirror.
if (typeof Range !== "undefined") {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as DOMRectList;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
}

function createGlobeSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "13.5");
  svg.setAttribute("height", "13.5");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");

  const circle = document.createElementNS(ns, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "10");
  svg.append(circle);

  const path1 = document.createElementNS(ns, "path");
  path1.setAttribute("d", "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20");
  svg.append(path1);

  const path2 = document.createElementNS(ns, "path");
  path2.setAttribute("d", "M2 12h20");
  svg.append(path2);

  return svg;
}

function createReferenceSvg(directory: boolean): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute(
    "d",
    directory
      ? "M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z"
      : "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 13h8M8 17h8",
  );
  svg.append(path);
  return svg;
}

function createCommandSvg(kind: CommandPillIconKind): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");

  const addPath = (d: string) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  };
  const addRect = (x: string, y: string, w: string, h: string, rx: string) => {
    const r = document.createElementNS(ns, "rect");
    r.setAttribute("x", x);
    r.setAttribute("y", y);
    r.setAttribute("width", w);
    r.setAttribute("height", h);
    r.setAttribute("rx", rx);
    svg.append(r);
  };
  const addCircle = (cx: string, cy: string, rad: string) => {
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", cx);
    c.setAttribute("cy", cy);
    c.setAttribute("r", rad);
    svg.append(c);
  };

  switch (kind) {
    case "skill":
      addPath(
        "M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z",
      );
      addPath("m3.3 7 8.7 5 8.7-5");
      addPath("M12 22V12");
      break;
    case "subagents":
      addCircle("12", "18", "3");
      addCircle("6", "6", "3");
      addCircle("18", "6", "3");
      addPath("M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9");
      addPath("M12 12v3");
      break;
    case "model":
      addRect("4", "4", "16", "16", "2");
      addRect("9", "9", "6", "6", "1");
      addPath("M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2");
      break;
    case "effort":
      addPath(
        "M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4",
      );
      break;
    case "side":
      addPath("M15 10l5 5-5 5");
      addPath("M4 4v7a4 4 0 0 0 4 4h12");
      break;
    default:
      addRect("3", "3", "18", "18", "3");
      addPath("m7 15 3-3-3-3");
      addPath("M13 15h4");
      break;
  }
  return svg;
}

interface RichComposerContext {
  disabled: boolean;
  currentHostId: string;
  references: ComposerReference[];
  syncImagePreviews: () => void;
}

const richContextMap = new WeakMap<object, RichComposerContext>();

const LinkPill = TiptapNode.create({
  name: "linkPill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      label: { default: "" },
      href: { default: "" },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-link-href]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        class: "composer-link-pill",
        "data-link-href": HTMLAttributes.href,
      }),
      String(HTMLAttributes.label ?? ""),
    ];
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/,
        type: this.type,
        getAttributes: (match) => ({
          label: match[1],
          href: match[2],
        }),
      }),
    ];
  },

  addNodeView() {
    return ({ node }) => {
      let currentNode = node;
      const dom = document.createElement("span");
      dom.className = "composer-link-pill";
      dom.contentEditable = "false";

      const icon = createGlobeSvg();
      const textSpan = document.createElement("span");
      textSpan.className = "composer-link-pill-label";
      dom.append(icon, textSpan);

      const syncAttrs = (target: typeof node) => {
        const label = String(target.attrs.label ?? "");
        const href = String(target.attrs.href ?? "");
        dom.dataset.linkHref = href;
        dom.dataset.linkLabel = label;
        dom.title = href;
        dom.setAttribute("aria-label", `${label} (${href})`);
        textSpan.textContent = label;
      };
      syncAttrs(currentNode);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type !== currentNode.type) return false;
          currentNode = updatedNode;
          syncAttrs(currentNode);
          return true;
        },
        selectNode() {
          dom.classList.add("is-selected");
        },
        deselectNode() {
          dom.classList.remove("is-selected");
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});

const CommandPill = TiptapNode.create({
  name: "commandPill",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      name: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-command-name") ?? "",
      },
      icon: {
        default: "command",
        parseHTML: (element) =>
          element.getAttribute("data-command-icon") ?? "command",
      },
      title: { default: "" },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-command-name]" }];
  },

  renderText({ node }) {
    return `/${String(node.attrs.name ?? "")}`;
  },

  renderHTML({ HTMLAttributes }) {
    const name = String(HTMLAttributes.name ?? "");
    const icon = String(HTMLAttributes.icon ?? "command");
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        class: "composer-command-pill",
        "data-command-name": name,
        "data-command-icon": icon,
      }),
      `/${name}`,
    ];
  },

  addNodeView() {
    return ({ node }) => {
      let currentNode = node;
      const dom = document.createElement("span");
      dom.className = "composer-command-pill";
      dom.contentEditable = "false";

      const renderPillDom = (target: typeof node) => {
        dom.replaceChildren();
        const name = String(target.attrs.name ?? "");
        const iconKind = (target.attrs.icon ??
          "command") as CommandPillIconKind;
        dom.dataset.commandName = name;
        dom.dataset.commandIcon = iconKind;

        const iconEl = createCommandSvg(iconKind);
        const textSpan = document.createElement("span");
        textSpan.className = "composer-command-pill-label";
        textSpan.textContent = name;
        dom.append(iconEl, textSpan);
      };
      renderPillDom(currentNode);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type !== currentNode.type) return false;
          currentNode = updatedNode;
          renderPillDom(currentNode);
          return true;
        },
        selectNode() {
          dom.classList.add("is-selected");
        },
        deselectNode() {
          dom.classList.remove("is-selected");
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});

const ReferenceChip = TiptapNode.create({
  name: "referenceChip",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      path: { default: "" },
      name: { default: "" },
      directory: { default: false },
      mimeType: { default: null },
      quoteText: { default: null },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-reference-path]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        class: "composer-inline-reference",
        "data-reference-path": HTMLAttributes.path,
      }),
      String(HTMLAttributes.name ?? ""),
    ];
  },

  addNodeView() {
    return ({ node, editor }) => {
      let currentNode = node;
      const ctx = richContextMap.get(editor);
      const chip = document.createElement("span");
      chip.className = "composer-inline-reference";
      chip.contentEditable = "false";

      const renderChipDom = (targetNode: typeof node) => {
        chip.replaceChildren();
        const path = String(targetNode.attrs.path ?? "");
        const name = String(targetNode.attrs.name ?? path);
        const directory = Boolean(targetNode.attrs.directory);
        const mimeType =
          typeof targetNode.attrs.mimeType === "string"
            ? targetNode.attrs.mimeType
            : undefined;
        const quoteText =
          typeof targetNode.attrs.quoteText === "string"
            ? targetNode.attrs.quoteText
            : undefined;
        const currentCtx = richContextMap.get(editor);
        const entry: ComposerReference = currentCtx?.references.find(
          (r) => r.path === path,
        ) ?? {
          path,
          name,
          directory,
          mimeType,
          ...(quoteText !== undefined ? { quoteRef: { text: quoteText } } : {}),
        };
        chip.dataset.referencePath = path;

        if (entry.sessionRef || entry.contextRef || path.startsWith("ctx://")) {
          chip.className = entry.sessionRef
            ? "composer-inline-reference composer-inline-reference--session"
            : "composer-inline-reference composer-inline-reference--context";
          if (entry.sessionRef) {
            chip.dataset.sessionReferencePath = path;
          } else {
            delete chip.dataset.sessionReferencePath;
            chip.title = entry.contextRef?.uri ?? path;
          }
          delete chip.dataset.quoteReferencePath;
          if (entry.sessionRef) chip.removeAttribute("title");
          const atEl = document.createElement("span");
          atEl.className = "composer-inline-reference-at";
          atEl.setAttribute("aria-hidden", "true");
          atEl.textContent = "@";
          chip.append(atEl);
          const nameEl = document.createElement("span");
          nameEl.className = "composer-inline-reference-name";
          nameEl.textContent = entry.name || name;
          chip.append(nameEl);
        } else if (entry.quoteRef) {
          chip.className =
            "composer-inline-reference composer-inline-reference--quote";
          chip.dataset.quoteReferencePath = path;
          delete chip.dataset.sessionReferencePath;
          chip.removeAttribute("title");
          const nameEl = document.createElement("span");
          nameEl.className = "composer-inline-reference-name";
          nameEl.textContent = entry.name || name;
          chip.append(nameEl);
        } else {
          chip.className = "composer-inline-reference";
          delete chip.dataset.sessionReferencePath;
          delete chip.dataset.quoteReferencePath;
          chip.title = path;

          if (!directory && referenceKind(entry) === "image") {
            const imgTarget = document.createElement("span");
            imgTarget.className = "composer-inline-image";
            imgTarget.dataset.imagePreviewPath = path;
            chip.append(imgTarget);
          } else {
            chip.append(createReferenceSvg(directory));
            const nameEl = document.createElement("span");
            nameEl.className = "composer-inline-reference-name";
            nameEl.textContent = name;
            chip.append(nameEl);
          }
        }

        ctx?.syncImagePreviews();
      };

      renderChipDom(currentNode);

      return {
        dom: chip,
        update(updatedNode) {
          if (updatedNode.type !== currentNode.type) return false;
          currentNode = updatedNode;
          renderChipDom(currentNode);
          return true;
        },
        selectNode() {
          chip.classList.add("is-selected");
        },
        deselectNode() {
          chip.classList.remove("is-selected");
        },
        ignoreMutation() {
          return true;
        },
        destroy() {
          richContextMap.get(editor)?.syncImagePreviews();
        },
      };
    };
  },
});

const ComposerCodeBlock = CodeBlock.extend({
  renderHTML({ node, HTMLAttributes }) {
    const lang = String(node.attrs.language ?? "").trim();
    return [
      "pre",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        class: "composer-md-codeblock",
        "data-language": lang || "代码",
      }),
      ["code", lang ? { class: `language-${lang}` } : {}, 0],
    ];
  },
});

const ConfiguredStarterKit = StarterKit.configure({
  trailingNode: false,
  link: false,
  underline: false,
  dropcursor: false,
  codeBlock: false,
});
const ConfiguredTaskItem = TaskItem.configure({ nested: true });
const ConfiguredTable = Table.configure({ resizable: false });

interface AncestorTableInfo {
  tableDepth: number;
  tablePos: number;
  tableNode: ProseMirrorNode;
  rowDepth: number;
  rowIndex: number;
  rowNode: ProseMirrorNode;
  cellDepth: number;
  cellIndex: number;
  cellPos: number;
  cellNode: ProseMirrorNode;
}

function isTableContentEmpty(node: ProseMirrorNode): boolean {
  let hasContent = false;
  node.descendants((child) => {
    if (hasContent) return false;
    if (child.isText) {
      if ((child.text ?? "").trim().length > 0) {
        hasContent = true;
        return false;
      }
      return;
    }
    if (
      child.type.name === "referenceChip" ||
      child.type.name === "linkPill" ||
      child.type.name === "commandPill"
    ) {
      hasContent = true;
      return false;
    }
  });
  return !hasContent;
}

function findEnclosingTable($pos: ResolvedPos): {
  tableDepth: number;
  tablePos: number;
  tableNode: ProseMirrorNode;
} | null {
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name === "table") {
      return {
        tableDepth: d,
        tablePos: $pos.before(d),
        tableNode: node,
      };
    }
  }
  return null;
}

function findAncestorTable($pos: ResolvedPos): AncestorTableInfo | null {
  let tableDepth = -1;
  let rowDepth = -1;
  let cellDepth = -1;
  for (let d = $pos.depth; d > 0; d--) {
    const name = $pos.node(d).type.name;
    if (cellDepth === -1 && (name === "tableCell" || name === "tableHeader")) {
      cellDepth = d;
    } else if (rowDepth === -1 && name === "tableRow") {
      rowDepth = d;
    } else if (name === "table") {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth === -1 || rowDepth === -1 || cellDepth === -1) return null;
  return {
    tableDepth,
    tablePos: $pos.before(tableDepth),
    tableNode: $pos.node(tableDepth),
    rowDepth,
    rowIndex: $pos.index(tableDepth),
    rowNode: $pos.node(rowDepth),
    cellDepth,
    cellIndex: $pos.index(rowDepth),
    cellPos: $pos.before(cellDepth),
    cellNode: $pos.node(cellDepth),
  };
}

function tableCellPositions(
  tableNode: ProseMirrorNode,
  tablePos: number,
): number[] {
  const positions: number[] = [];
  let rowPos = tablePos + 1;
  for (let r = 0; r < tableNode.childCount; r++) {
    const row = tableNode.child(r);
    let cellPos = rowPos + 1;
    for (let c = 0; c < row.childCount; c++) {
      positions.push(cellPos);
      cellPos += row.child(c).nodeSize;
    }
    rowPos += row.nodeSize;
  }
  return positions;
}

function deleteTableRange(
  editor: Editor,
  from: number,
  to: number,
  direction: "backward" | "forward",
): boolean {
  const { state } = editor;
  const tr = state.tr;
  if (from <= 0 && to >= state.doc.content.size) {
    tr.replaceWith(
      0,
      state.doc.content.size,
      state.schema.nodes.paragraph.create(),
    );
    tr.setSelection(TextSelection.create(tr.doc, 1));
  } else {
    tr.delete(from, to);
    const clamped = Math.min(from, tr.doc.content.size);
    const bias =
      direction === "backward"
        ? clamped > 0
          ? -1
          : 1
        : clamped < tr.doc.content.size
          ? 1
          : -1;
    tr.setSelection(TextSelection.near(tr.doc.resolve(clamped), bias));
  }
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

function selectEntireTable(
  editor: Editor,
  tablePos: number,
  tableNode: ProseMirrorNode,
): boolean {
  const cells = tableCellPositions(tableNode, tablePos);
  if (!cells.length) return false;
  const sel = CellSelection.create(
    editor.state.doc,
    cells[0],
    cells[cells.length - 1],
  );
  editor.view.dispatch(editor.state.tr.setSelection(sel).scrollIntoView());
  return true;
}

function handleTableDeletion(
  editor: Editor,
  direction: "backward" | "forward",
  isModified = false,
): boolean {
  const { state } = editor;
  const { selection, doc } = state;

  if (
    selection instanceof NodeSelection &&
    selection.node.type.name === "table"
  ) {
    return deleteTableRange(editor, selection.from, selection.to, direction);
  }

  if (selection instanceof AllSelection) {
    let hasTable = false;
    doc.forEach((child) => {
      if (child.type.name === "table") hasTable = true;
    });
    if (hasTable) {
      return deleteTableRange(editor, 0, doc.content.size, direction);
    }
    return false;
  }

  if (selection instanceof CellSelection) {
    const table = findEnclosingTable(selection.$anchorCell);
    if (!table) return false;
    const totalCells = tableCellPositions(
      table.tableNode,
      table.tablePos,
    ).length;
    if (selection.ranges.length >= totalCells) {
      return deleteTableRange(
        editor,
        table.tablePos,
        table.tablePos + table.tableNode.nodeSize,
        direction,
      );
    }
    let allSelectedEmpty = true;
    selection.forEachCell((cell) => {
      if (!isTableContentEmpty(cell)) allSelectedEmpty = false;
    });
    if (allSelectedEmpty) {
      if (isTableContentEmpty(table.tableNode)) {
        return deleteTableRange(
          editor,
          table.tablePos,
          table.tablePos + table.tableNode.nodeSize,
          direction,
        );
      }
      if (selection.isRowSelection()) {
        return editor.commands.deleteRow();
      }
      if (selection.isColSelection()) {
        return editor.commands.deleteColumn();
      }
    }
    return false;
  }

  if (!selection.empty) {
    const fromTable = findAncestorTable(selection.$from);
    const toTable = findAncestorTable(selection.$to);
    if (!fromTable && !toTable) {
      let hasTable = false;
      doc.nodesBetween(selection.from, selection.to, (node) => {
        if (node.type.name === "table") {
          hasTable = true;
          return false;
        }
      });
      if (
        hasTable &&
        selection.from <= 1 &&
        selection.to >= doc.content.size - 1
      ) {
        return deleteTableRange(editor, 0, doc.content.size, direction);
      }
      return false;
    }
    if (fromTable && toTable && fromTable.tablePos === toTable.tablePos) {
      const cells = tableCellPositions(fromTable.tableNode, fromTable.tablePos);
      if (cells.length > 0) {
        const firstCell = doc.nodeAt(cells[0]);
        const lastCell = doc.nodeAt(cells[cells.length - 1]);
        const firstTextStart = firstCell ? cells[0] + 2 : fromTable.tablePos;
        const lastTextEnd = lastCell
          ? cells[cells.length - 1] + lastCell.nodeSize - 2
          : fromTable.tablePos + fromTable.tableNode.nodeSize;
        if (selection.from <= firstTextStart && selection.to >= lastTextEnd) {
          return deleteTableRange(
            editor,
            fromTable.tablePos,
            fromTable.tablePos + fromTable.tableNode.nodeSize,
            direction,
          );
        }
      }
      return false;
    }
    const deleteFrom =
      fromTable && selection.from <= fromTable.tablePos + 4
        ? fromTable.tablePos
        : selection.from;
    const deleteTo =
      toTable &&
      selection.to >= toTable.tablePos + toTable.tableNode.nodeSize - 4
        ? toTable.tablePos + toTable.tableNode.nodeSize
        : selection.to;
    if (deleteFrom !== selection.from || deleteTo !== selection.to) {
      return deleteTableRange(editor, deleteFrom, deleteTo, direction);
    }
    return false;
  }

  const info = findAncestorTable(selection.$from);
  if (info) {
    if (isTableContentEmpty(info.tableNode)) {
      return deleteTableRange(
        editor,
        info.tablePos,
        info.tablePos + info.tableNode.nodeSize,
        direction,
      );
    }

    const $from = selection.$from;
    const atCellStart =
      $from.parentOffset === 0 && $from.index(info.cellDepth) === 0;
    const atCellEnd =
      $from.parentOffset === $from.parent.content.size &&
      $from.index(info.cellDepth) === info.cellNode.childCount - 1;

    if (direction === "backward" && atCellStart) {
      if (
        info.rowIndex > 0 &&
        isTableContentEmpty(info.rowNode) &&
        info.tableNode.childCount > 1
      ) {
        let rPos = info.tablePos + 1;
        for (let r = 0; r < info.rowIndex - 1; r++) {
          rPos += info.tableNode.child(r).nodeSize;
        }
        const prevRow = info.tableNode.child(info.rowIndex - 1);
        const targetPos = rPos + prevRow.nodeSize - 3;
        const deleted = editor.commands.deleteRow();
        if (deleted) {
          const nextDoc = editor.state.doc;
          const clamped = Math.min(targetPos, nextDoc.content.size);
          editor.view.dispatch(
            editor.state.tr
              .setSelection(TextSelection.near(nextDoc.resolve(clamped), -1))
              .scrollIntoView(),
          );
        }
        return deleted;
      }

      if (!isModified && (info.rowIndex > 0 || info.cellIndex > 0)) {
        const cells = tableCellPositions(info.tableNode, info.tablePos);
        const currentIdx = cells.indexOf(info.cellPos);
        if (currentIdx > 0) {
          const prevCellPos = cells[currentIdx - 1];
          const prevCell = doc.nodeAt(prevCellPos);
          if (prevCell) {
            const endPos = prevCellPos + prevCell.nodeSize - 2;
            editor.view.dispatch(
              state.tr
                .setSelection(TextSelection.near(doc.resolve(endPos), -1))
                .scrollIntoView(),
            );
            return true;
          }
        }
      }
      return false;
    }

    if (direction === "forward" && atCellEnd) {
      if (
        info.rowIndex > 0 &&
        isTableContentEmpty(info.rowNode) &&
        info.tableNode.childCount > 1
      ) {
        return editor.commands.deleteRow();
      }
      return false;
    }

    return false;
  }

  const $from = selection.$from;
  if ($from.depth === 1 && $from.parent.isTextblock) {
    const blockIndex = $from.index(0);
    if (
      direction === "backward" &&
      $from.parentOffset === 0 &&
      blockIndex > 0
    ) {
      const prevBlock = doc.child(blockIndex - 1);
      if (prevBlock.type.name === "table") {
        const prevPos = $from.before(1) - prevBlock.nodeSize;
        if (isTableContentEmpty(prevBlock)) {
          return deleteTableRange(
            editor,
            prevPos,
            prevPos + prevBlock.nodeSize,
            "backward",
          );
        }
        return selectEntireTable(editor, prevPos, prevBlock);
      }
    }
    if (
      direction === "forward" &&
      $from.parentOffset === $from.parent.content.size &&
      blockIndex + 1 < doc.childCount
    ) {
      const nextBlock = doc.child(blockIndex + 1);
      if (nextBlock.type.name === "table") {
        const nextPos = $from.after(1);
        if (isTableContentEmpty(nextBlock)) {
          return deleteTableRange(
            editor,
            nextPos,
            nextPos + nextBlock.nodeSize,
            "forward",
          );
        }
        return selectEntireTable(editor, nextPos, nextBlock);
      }
    }
  }

  return false;
}

interface Props {
  value: string;
  references: ComposerReference[];
  currentHostId?: string;
  recognizedCommands?: ReadonlyMap<string, ComposerCommandTokenMeta>;
  activeCommandTriggerStart?: number | null;
  label: string;
  placeholder: string;
  disabled: boolean;
  autocomplete: {
    "aria-autocomplete": "list";
    "aria-controls"?: string;
    "aria-expanded": boolean;
    "aria-activedescendant"?: string;
  };
  onEdit: (
    text: string,
    references: ComposerReference[],
    caret: InlineSelection | null,
  ) => void;
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onInputState: (text: string, offset: number) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (text: string, offset: number) => void;
  renderImage: (entry: ComposerReference) => ReactNode;
  loadSkillInfo?: (name: string) => Promise<SkillInfo | null>;
}

function distinctCommandTitle(
  name: string,
  candidate?: string,
): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed || trimmed === name || trimmed === `/${name}`) return undefined;
  const normalizedSlug = name
    .replace(/[-_:]+/g, " ")
    .trim()
    .toLowerCase();
  if (trimmed.toLowerCase() === normalizedSlug) return undefined;
  return trimmed;
}

function ComposerCommandTooltip({
  id,
  anchor,
  name,
  icon,
  meta,
  skillInfo,
}: {
  id: string;
  anchor: DOMRect;
  name: string;
  icon: CommandPillIconKind;
  meta?: ComposerCommandTokenMeta;
  skillInfo?: SkillInfo | null;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();

  const humanTitle = distinctCommandTitle(name, skillInfo?.name ?? meta?.title);
  const description =
    skillInfo?.description?.trim() ||
    meta?.description?.trim() ||
    (icon === "skill" ? "此技能未提供描述" : undefined);
  const argumentHint = meta?.argumentHint?.trim();

  useLayoutEffect(() => {
    const box = cardRef.current?.getBoundingClientRect();
    if (!box) return;
    const above = anchor.top - box.height - 8;
    const below = anchor.bottom + 6;
    setPosition({
      left: Math.max(
        8,
        Math.min(
          anchor.left + anchor.width / 2 - box.width / 2,
          window.innerWidth - box.width - 8,
        ),
      ),
      top:
        above >= 8
          ? above
          : Math.max(8, Math.min(below, window.innerHeight - box.height - 8)),
    });
  }, [anchor, humanTitle, description, skillInfo?.directory]);

  return createPortal(
    <div
      ref={cardRef}
      id={id}
      role="tooltip"
      className="composer-command-tooltip"
      style={{
        left: position?.left,
        top: position?.top,
        visibility: position ? "visible" : "hidden",
      }}
    >
      <div className="composer-command-tooltip-header">
        <span className="composer-command-tooltip-id">
          <span className="composer-command-tooltip-slug">{`/${name}`}</span>
          {argumentHint && (
            <span className="composer-command-tooltip-args">
              {argumentHint}
            </span>
          )}
        </span>
        <Badge>{icon === "skill" ? "技能" : "命令"}</Badge>
      </div>
      {humanTitle && (
        <div className="composer-command-tooltip-title">{humanTitle}</div>
      )}
      {description && (
        <p className="composer-command-tooltip-desc">{description}</p>
      )}
      {icon === "skill" && skillInfo?.directory && (
        <div className="composer-command-tooltip-path">
          {skillInfo.directory}
        </div>
      )}
    </div>,
    document.body,
  );
}

function countDocCommandPills(doc: ProseMirrorNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type.name === "commandPill") count++;
  });
  return count;
}

function countJsonCommandPills(node: JSONContent): number {
  let count = node.type === "commandPill" ? 1 : 0;
  if (node.content) {
    for (const child of node.content) count += countJsonCommandPills(child);
  }
  return count;
}

function signature(
  text: string,
  references: ComposerReference[],
  recognizedCommands?: ReadonlyMap<string, ComposerCommandTokenMeta>,
  activeCommandTriggerStart?: number | null,
): string {
  const matchedCommands: [string, string, string][] = [];
  if (recognizedCommands && recognizedCommands.size > 0 && text.includes("/")) {
    const regex = /(?:^|[ \t\n])\/([^\s/]+)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const meta = recognizedCommands.get(m[1]);
      if (meta) matchedCommands.push([meta.name, meta.icon, meta.title ?? ""]);
    }
  }
  const normalizedTriggerStart =
    activeCommandTriggerStart !== null &&
    activeCommandTriggerStart !== undefined &&
    activeCommandTriggerStart >= 0 &&
    activeCommandTriggerStart < text.length &&
    text[activeCommandTriggerStart] === "/"
      ? activeCommandTriggerStart
      : null;
  return JSON.stringify([
    text,
    references.map((entry) => [
      entry.path,
      entry.name,
      entry.directory,
      entry.mimeType,
      entry.sessionRef?.hostName ?? "",
      entry.contextRef?.uri ?? "",
      entry.quoteRef?.text ?? "",
      Math.max(0, Math.min(text.length, entry.inlineOffset ?? text.length)),
    ]),
    matchedCommands,
    normalizedTriggerStart,
  ]);
}

export const ComposerRichInput = forwardRef<InlineReferenceInputHandle, Props>(
  function ComposerRichInput(props, handle) {
    const shellRef = useRef<HTMLDivElement>(null);
    const propsRef = useRef(props);
    propsRef.current = props;
    const tooltipId = useId();
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hoveredElRef = useRef<HTMLElement | null>(null);
    const [hoverPending, setHoverPending] = useState(false);
    const [hoveredCommand, setHoveredCommand] = useState<{
      name: string;
      icon: CommandPillIconKind;
      anchor: DOMRect;
    } | null>(null);
    const [hoveredSkillInfo, setHoveredSkillInfo] = useState<{
      name: string;
      info: SkillInfo | null;
    } | null>(null);

    const cancelCommandHover = useCallback(() => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (hoveredElRef.current) {
        hoveredElRef.current.removeAttribute("aria-describedby");
        hoveredElRef.current = null;
      }
      setHoverPending(false);
      setHoveredCommand(null);
    }, []);

    const scheduleCommandHover = useCallback(
      (pill: HTMLElement) => {
        if (propsRef.current.autocomplete["aria-expanded"]) return;
        const name = pill.dataset.commandName ?? "";
        if (!name) return;
        if (
          hoveredElRef.current === pill &&
          (hoverTimerRef.current || hoveredCommand)
        ) {
          return;
        }
        if (hoveredElRef.current && hoveredElRef.current !== pill) {
          hoveredElRef.current.removeAttribute("aria-describedby");
        }
        if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current);
        hoveredElRef.current = pill;
        setHoveredCommand(null);
        setHoverPending(true);
        const icon = (pill.dataset.commandIcon ??
          "command") as CommandPillIconKind;
        if (icon === "skill" && propsRef.current.loadSkillInfo) {
          void propsRef.current
            .loadSkillInfo(name)
            .then((info) => {
              if (hoveredElRef.current === pill) {
                setHoveredSkillInfo({ name, info });
              }
            })
            .catch(() => undefined);
        }
        hoverTimerRef.current = setTimeout(() => {
          hoverTimerRef.current = null;
          setHoverPending(false);
          if (
            !pill.isConnected ||
            hoveredElRef.current !== pill ||
            propsRef.current.autocomplete["aria-expanded"]
          ) {
            return;
          }
          pill.setAttribute("aria-describedby", tooltipId);
          setHoveredCommand({
            name,
            icon,
            anchor: pill.getBoundingClientRect(),
          });
        }, 350);
      },
      [hoveredCommand, tooltipId],
    );

    const ariaExpanded = props.autocomplete["aria-expanded"];
    useEffect(() => () => cancelCommandHover(), [cancelCommandHover]);
    useEffect(() => {
      if (props.disabled || ariaExpanded) {
        cancelCommandHover();
      }
    }, [cancelCommandHover, props.disabled, ariaExpanded]);
    useEffect(() => {
      if (!hoveredCommand && !hoverPending) return;
      const onKey = (event: globalThis.KeyboardEvent) => {
        if (event.key === "Escape") cancelCommandHover();
      };
      window.addEventListener("keydown", onKey);
      window.addEventListener("resize", cancelCommandHover);
      window.addEventListener("scroll", cancelCommandHover, true);
      return () => {
        window.removeEventListener("keydown", onKey);
        window.removeEventListener("resize", cancelCommandHover);
        window.removeEventListener("scroll", cancelCommandHover, true);
      };
    }, [cancelCommandHover, hoverPending, hoveredCommand]);

    const composingRef = useRef(false);
    const syncingExternalRef = useRef(false);
    const lastSerializedSig = useRef(
      signature(
        props.value,
        props.references,
        props.recognizedCommands,
        props.activeCommandTriggerStart,
      ),
    );
    const lastSelectionRef = useRef<InlineSelection>({
      start: props.value.length,
      end: props.value.length,
    });
    const [imageTargets, setImageTargets] = useState<
      { entry: ComposerReference; target: HTMLElement }[]
    >([]);
    const imageTargetsRef = useRef<
      { entry: ComposerReference; target: HTMLElement }[]
    >([]);

    const collectImageTargets = () => {
      const shell = shellRef.current;
      if (!shell) return;
      const nodes = Array.from(
        shell.querySelectorAll<HTMLElement>("[data-image-preview-path]"),
      );
      const byPath = new Map(
        propsRef.current.references.map((entry) => [entry.path, entry]),
      );
      const next = nodes
        .map((target) => {
          const entry = byPath.get(target.dataset.imagePreviewPath ?? "");
          return entry ? { entry, target } : null;
        })
        .filter(
          (item): item is { entry: ComposerReference; target: HTMLElement } =>
            item !== null,
        );
      const prev = imageTargetsRef.current;
      if (
        prev.length === next.length &&
        prev.every(
          (p, idx) =>
            p.target === next[idx].target &&
            p.entry.path === next[idx].entry.path,
        )
      ) {
        return;
      }
      imageTargetsRef.current = next;
      setImageTargets(next);
    };

    const ComposerKeyboard = useRef(
      Extension.create({
        name: "composerKeyboard",
        priority: 1000,
        addKeyboardShortcuts() {
          return {
            Backspace: ({ editor }) => {
              const { selection } = editor.state;
              if (
                selection instanceof NodeSelection &&
                (selection.node.type.name === "commandPill" ||
                  selection.node.type.name === "referenceChip" ||
                  selection.node.type.name === "linkPill")
              ) {
                editor.view.dispatch(
                  editor.state.tr.delete(selection.from, selection.to),
                );
                return true;
              }
              if (!selection.empty) {
                return handleTableDeletion(editor, "backward", false);
              }
              const before = selection.$from.nodeBefore;
              if (
                before &&
                (before.type.name === "commandPill" ||
                  before.type.name === "referenceChip")
              ) {
                editor.view.dispatch(
                  editor.state.tr.delete(
                    selection.from - before.nodeSize,
                    selection.from,
                  ),
                );
                return true;
              }
              return handleTableDeletion(editor, "backward", false);
            },
            "Mod-Backspace": ({ editor }) =>
              handleTableDeletion(editor, "backward", true),
            "Alt-Backspace": ({ editor }) =>
              handleTableDeletion(editor, "backward", true),
            Delete: ({ editor }) => {
              const { selection } = editor.state;
              if (
                selection instanceof NodeSelection &&
                (selection.node.type.name === "commandPill" ||
                  selection.node.type.name === "referenceChip" ||
                  selection.node.type.name === "linkPill")
              ) {
                editor.view.dispatch(
                  editor.state.tr.delete(selection.from, selection.to),
                );
                return true;
              }
              if (!selection.empty) {
                return handleTableDeletion(editor, "forward", false);
              }
              const after = selection.$from.nodeAfter;
              if (
                after &&
                (after.type.name === "commandPill" ||
                  after.type.name === "referenceChip")
              ) {
                editor.view.dispatch(
                  editor.state.tr.delete(
                    selection.from,
                    selection.from + after.nodeSize,
                  ),
                );
                return true;
              }
              return handleTableDeletion(editor, "forward", false);
            },
            "Mod-Delete": ({ editor }) =>
              handleTableDeletion(editor, "forward", true),
            "Alt-Delete": ({ editor }) =>
              handleTableDeletion(editor, "forward", true),
            Enter: () => {
              // Plain Enter is strictly owned by Composer (submit or autocomplete menu)
              return true;
            },
            "Shift-Enter": ({ editor }) => {
              const { state } = editor;
              const { $from } = state.selection;

              // 1. Inside codeBlock: trailing blank line exits below; otherwise newline
              for (let d = $from.depth; d > 0; d--) {
                const ancestor = $from.node(d);
                if (ancestor.type.name === "codeBlock") {
                  const codeText = ancestor.textContent;
                  const atEnd = $from.parentOffset === ancestor.content.size;
                  if (atEnd && codeText.endsWith("\n")) {
                    const blockEnd = $from.after(d);
                    const tr = state.tr
                      .delete($from.pos - 1, $from.pos)
                      .insert(
                        blockEnd - 1,
                        state.schema.nodes.paragraph.create(),
                      );
                    tr.setSelection(TextSelection.create(tr.doc, blockEnd));
                    editor.view.dispatch(tr);
                    return true;
                  }
                  return editor.commands.newlineInCode();
                }
              }

              // 2. Inside Table: empty last row exits table; otherwise add row below
              for (let d = $from.depth; d > 0; d--) {
                const ancestor = $from.node(d);
                if (ancestor.type.name === "tableRow") {
                  const tableDepth = d - 1;
                  const tableNode = $from.node(tableDepth);
                  const rowIndex = $from.index(tableDepth);
                  const rowEmpty = isTableContentEmpty(ancestor);
                  if (
                    rowEmpty &&
                    rowIndex === tableNode.childCount - 1 &&
                    tableNode.childCount > 1
                  ) {
                    editor.commands.deleteRow();
                    const currentState = editor.state;
                    const $pos = currentState.selection.$from;
                    for (let td = $pos.depth; td > 0; td--) {
                      if ($pos.node(td).type.name === "table") {
                        const afterTable = $pos.after(td);
                        const tr = currentState.tr.insert(
                          afterTable,
                          currentState.schema.nodes.paragraph.create(),
                        );
                        tr.setSelection(
                          TextSelection.create(tr.doc, afterTable + 1),
                        );
                        editor.view.dispatch(tr);
                        return true;
                      }
                    }
                    return true;
                  }
                  editor.commands.addRowAfter();
                  editor.commands.goToNextCell();
                  return true;
                }
              }

              // 3. Inside TaskItem or ListItem: auto-continue or exit empty item
              for (let d = $from.depth; d > 0; d--) {
                const ancestor = $from.node(d);
                if (
                  ancestor.type.name === "taskItem" ||
                  ancestor.type.name === "listItem"
                ) {
                  const firstChild = ancestor.firstChild;
                  const isEmptyItem =
                    ancestor.childCount === 1 &&
                    firstChild?.type.name === "paragraph" &&
                    firstChild.content.size === 0;
                  if (isEmptyItem) {
                    return editor.commands.liftListItem(ancestor.type.name);
                  }
                  return editor.commands.splitListItem(ancestor.type.name);
                }
              }

              // 4. Inside Blockquote: empty paragraph exits blockquote
              for (let d = $from.depth; d > 0; d--) {
                if ($from.node(d).type.name === "blockquote") {
                  if ($from.parent.content.size === 0) {
                    return editor.commands.lift("blockquote");
                  }
                  return editor.commands.splitBlock();
                }
              }

              // 5. Paragraph fence trigger: ```lang + Shift+Enter -> codeBlock
              if ($from.parent.type.name === "paragraph") {
                const lineText = $from.parent.textContent;
                const fenceMatch = lineText.match(
                  /^[ \t]{0,3}(?:```|~~~)([A-Za-z0-9_+-]*)[ \t]*$/,
                );
                if (fenceMatch) {
                  const language = fenceMatch[1] || "";
                  return editor
                    .chain()
                    .deleteRange({
                      from: $from.start(),
                      to: $from.end(),
                    })
                    .setCodeBlock({ language })
                    .run();
                }

                // 6. Paragraph GFM table trigger: | a | b | + | --- | --- | + Shift+Enter
                if ($from.depth === 1) {
                  const docIndex = $from.index(0);
                  if (docIndex >= 1) {
                    const prevBlock = state.doc.child(docIndex - 1);
                    if (
                      prevBlock.type.name === "paragraph" &&
                      isTableHeaderPair(prevBlock.textContent, lineText)
                    ) {
                      const headers = splitTableRowRaw(prevBlock.textContent);
                      const prevStart = $from.before() - prevBlock.nodeSize;
                      const currEnd = $from.after();
                      const tableJson = {
                        type: "table",
                        content: [
                          {
                            type: "tableRow",
                            content: headers.map((h) => ({
                              type: "tableHeader",
                              content: [
                                {
                                  type: "paragraph",
                                  content: parseInlineMarkdown(
                                    h,
                                    propsRef.current.references,
                                    propsRef.current.recognizedCommands,
                                  ),
                                },
                              ],
                            })),
                          },
                          {
                            type: "tableRow",
                            content: headers.map(() => ({
                              type: "tableCell",
                              content: [{ type: "paragraph" }],
                            })),
                          },
                        ],
                      };
                      const tableNode = state.schema.nodeFromJSON(tableJson);
                      const tr = state.tr.replaceWith(
                        prevStart,
                        currEnd,
                        tableNode,
                      );
                      const firstRowSize = tableNode.child(0).nodeSize;
                      const targetPos = prevStart + 1 + firstRowSize + 2;
                      tr.setSelection(
                        TextSelection.near(
                          tr.doc.resolve(
                            Math.min(targetPos, tr.doc.content.size),
                          ),
                        ),
                      );
                      editor.view.dispatch(tr);
                      return true;
                    }
                  }
                }
              }

              // 7. Heading or plain paragraph: split into new paragraph below
              return editor.commands.splitBlock();
            },
            Tab: ({ editor }) => {
              if (propsRef.current.autocomplete["aria-expanded"]) {
                return false;
              }
              const { $from } = editor.state.selection;
              for (let d = $from.depth; d > 0; d--) {
                const name = $from.node(d).type.name;
                if (name === "tableRow") {
                  if (!editor.commands.goToNextCell()) {
                    editor.commands.addRowAfter();
                    editor.commands.goToNextCell();
                  }
                  return true;
                }
                if (name === "listItem" || name === "taskItem") {
                  return editor.commands.sinkListItem(name);
                }
              }
              return false;
            },
            "Shift-Tab": ({ editor }) => {
              const { $from } = editor.state.selection;
              for (let d = $from.depth; d > 0; d--) {
                const name = $from.node(d).type.name;
                if (name === "tableRow") {
                  return editor.commands.goToPreviousCell();
                }
                if (name === "listItem" || name === "taskItem") {
                  return editor.commands.liftListItem(name);
                }
              }
              return false;
            },
            ArrowDown: ({ editor }) => {
              if (propsRef.current.autocomplete["aria-expanded"]) {
                return false;
              }
              const { state } = editor;
              const { $from } = state.selection;
              for (let d = $from.depth; d > 0; d--) {
                const node = $from.node(d);
                if (node.type.name === "table") {
                  const rowDepth = d + 1;
                  if (
                    rowDepth <= $from.depth &&
                    $from.index(d) === node.childCount - 1 &&
                    $from.after(d) === state.doc.content.size
                  ) {
                    const afterPos = $from.after(d);
                    const tr = state.tr.insert(
                      afterPos,
                      state.schema.nodes.paragraph.create(),
                    );
                    tr.setSelection(TextSelection.create(tr.doc, afterPos + 1));
                    editor.view.dispatch(tr);
                    return true;
                  }
                }
              }
              return false;
            },
          };
        },
      }),
    ).current;

    const BulletListPreservingMarker = useRef(
      Extension.create({
        name: "bulletListMarkerAttr",
        addGlobalAttributes() {
          return [
            {
              types: ["bulletList"],
              attributes: {
                bullet: {
                  default: "-",
                  parseHTML: (el) => el.getAttribute("data-bullet") || "-",
                  renderHTML: (attrs) => ({
                    "data-bullet": attrs.bullet || "-",
                  }),
                },
              },
            },
          ];
        },
      }),
    ).current;

    const extensionsRef = useRef([
      ConfiguredStarterKit,
      ComposerCodeBlock,
      BulletListPreservingMarker,
      TaskList,
      ConfiguredTaskItem,
      ConfiguredTable,
      TableRow,
      TableHeader,
      TableCell,
      LinkPill,
      CommandPill,
      ReferenceChip,
      ComposerKeyboard,
    ]);
    const mountedRef = useRef(true);
    const pendingExternalClearRef = useRef(false);
    const initialContentRef = useRef<JSONContent | null>(null);
    if (initialContentRef.current === null) {
      initialContentRef.current = parseMarkdownToDoc(
        props.value,
        props.references,
        props.recognizedCommands,
        props.activeCommandTriggerStart,
      );
    }
    const editor = useEditor(
      {
        immediatelyRender: true,
        editable: !props.disabled,
        extensions: extensionsRef.current,
        content: initialContentRef.current,
        onUpdate: ({ editor: instance }) => {
          if (
            !mountedRef.current ||
            syncingExternalRef.current ||
            composingRef.current ||
            instance.isDestroyed
          )
            return;
          const { from, to } = instance.state.selection;
          const serialized = serializeDocWithSelection(
            instance.state.doc,
            propsRef.current.references,
            from,
            to,
          );
          const caret: InlineSelection = {
            start: serialized.selectionStart,
            end: serialized.selectionEnd,
            afterPath: serialized.afterPath,
            selectedPaths: serialized.selectedPaths,
          };
          const afterCommandPill =
            instance.state.selection.empty &&
            instance.state.selection.$from.nodeBefore?.type.name ===
              "commandPill";
          const triggerOffset = afterCommandPill ? -1 : caret.start;
          const nextTrigger = composerTrigger(serialized.text, triggerOffset);
          const nextActiveCmdStart =
            nextTrigger?.kind === "commands" ? nextTrigger.start : null;
          lastSelectionRef.current = caret;
          const nextSig = signature(
            serialized.text,
            serialized.references,
            propsRef.current.recognizedCommands,
            nextActiveCmdStart,
          );
          const hasPendingCommandConversion =
            !!propsRef.current.recognizedCommands?.size &&
            serialized.text.includes("/") &&
            countDocCommandPills(instance.state.doc) !==
              countJsonCommandPills(
                parseMarkdownToDoc(
                  serialized.text,
                  serialized.references,
                  propsRef.current.recognizedCommands,
                  nextActiveCmdStart,
                ),
              );
          lastSerializedSig.current = hasPendingCommandConversion
            ? ""
            : nextSig;
          collectImageTargets();
          if (!propsRef.current.disabled) {
            propsRef.current.onEdit(
              serialized.text,
              serialized.references,
              caret,
            );
            propsRef.current.onInputState(serialized.text, triggerOffset);
          }
        },
        onSelectionUpdate: ({ editor: instance }) => {
          if (
            !mountedRef.current ||
            syncingExternalRef.current ||
            composingRef.current ||
            instance.isDestroyed
          )
            return;
          const { from, to } = instance.state.selection;
          const serialized = serializeDocWithSelection(
            instance.state.doc,
            propsRef.current.references,
            from,
            to,
          );
          lastSelectionRef.current = {
            start: serialized.selectionStart,
            end: serialized.selectionEnd,
            afterPath: serialized.afterPath,
            selectedPaths: serialized.selectedPaths,
          };
        },
      },
      [extensionsRef.current],
    );

    if (editor) {
      richContextMap.set(editor, {
        disabled: props.disabled,
        currentHostId: props.currentHostId ?? "local",
        references: props.references,
        syncImagePreviews: collectImageTargets,
      });
    }

    const incomingSig = signature(
      props.value,
      props.references,
      props.recognizedCommands,
      props.activeCommandTriggerStart,
    );

    useLayoutEffect(() => {
      collectImageTargets();
    }, [props.disabled, incomingSig]);

    const ariaControls = props.autocomplete["aria-controls"];
    const ariaActiveDescendant = props.autocomplete["aria-activedescendant"];

    useLayoutEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        // Tiptap defers `editor.destroy()` via a timer; lock editability
        // synchronously on unmount so pending IME/DOM observer flushes cannot
        // emit stale edits after submission conceals the composer.
        if (editor && !editor.isDestroyed && editor.isEditable) {
          editor.setEditable(false, false);
        }
      };
    }, [editor]);

    useEffect(() => {
      if (!editor) return;
      const editable = !props.disabled;
      if (editor.isEditable !== editable) {
        editor.setEditable(editable, false);
      }
    }, [editor, props.disabled]);

    useLayoutEffect(() => {
      if (!editor) return;
      const dom = editor.view.dom;
      dom.classList.add("composer-inline-input", "composer-rich-input");
      const syncAttr = (name: string, val: string | undefined) => {
        if (val === undefined) {
          if (dom.hasAttribute(name)) dom.removeAttribute(name);
        } else if (dom.getAttribute(name) !== val) {
          dom.setAttribute(name, val);
        }
      };
      syncAttr("role", "textbox");
      syncAttr("aria-multiline", "true");
      syncAttr("aria-autocomplete", "list");
      syncAttr("aria-label", props.label);
      syncAttr("aria-disabled", String(props.disabled));
      syncAttr("aria-expanded", String(ariaExpanded));
      syncAttr("aria-controls", ariaControls);
      syncAttr("aria-activedescendant", ariaActiveDescendant);
      syncAttr("data-placeholder", props.placeholder);
    }, [
      editor,
      props.disabled,
      props.label,
      props.placeholder,
      ariaExpanded,
      ariaControls,
      ariaActiveDescendant,
    ]);

    useLayoutEffect(() => {
      if (!editor) return;
      if (composingRef.current) {
        if (
          incomingSig !== lastSerializedSig.current &&
          props.value === "" &&
          props.references.length === 0
        ) {
          pendingExternalClearRef.current = true;
        }
        return;
      }
      pendingExternalClearRef.current = false;
      if (incomingSig === lastSerializedSig.current) return;
      syncingExternalRef.current = true;
      try {
        const focused = editor.isFocused;
        const nextDoc = parseMarkdownToDoc(
          props.value,
          props.references,
          props.recognizedCommands,
          props.activeCommandTriggerStart,
        );
        editor.commands.setContent(nextDoc, { emitUpdate: false });
        // Seal the external sync as its own undo boundary so an immediate
        // follow-up edit (e.g. Backspace within 500ms) is not merged with it.
        editor.view.dispatch(closeHistory(editor.state.tr));
        lastSerializedSig.current = incomingSig;
        collectImageTargets();
        if (focused) {
          const pmPos = resolveDocPosFromMarkdownOffset(
            editor.state.doc,
            props.references,
            lastSelectionRef.current.start,
            lastSelectionRef.current.afterPath,
          );
          const tr = editor.state.tr.setSelection(
            TextSelection.near(editor.state.doc.resolve(pmPos)),
          );
          editor.view.dispatch(tr);
        }
      } finally {
        syncingExternalRef.current = false;
      }
    }, [editor, incomingSig]);

    useImperativeHandle(
      handle,
      () => ({
        focus: () => {
          if (!editor) return;
          editor.commands.focus();
        },
        selection: () => {
          if (!editor) return lastSelectionRef.current;
          const { from, to } = editor.state.selection;
          const serialized = serializeDocWithSelection(
            editor.state.doc,
            propsRef.current.references,
            from,
            to,
          );
          const sel: InlineSelection = {
            start: serialized.selectionStart,
            end: serialized.selectionEnd,
            afterPath: serialized.afterPath,
            selectedPaths: serialized.selectedPaths,
          };
          lastSelectionRef.current = sel;
          return sel;
        },
        setCaret: (offset: number, afterPath?: string) => {
          if (!editor) return;
          const pmPos = resolveDocPosFromMarkdownOffset(
            editor.state.doc,
            propsRef.current.references,
            offset,
            afterPath,
          );
          editor.commands.focus();
          const $pos = editor.state.doc.resolve(pmPos);
          const tr = editor.state.tr.setSelection(TextSelection.near($pos));
          editor.view.dispatch(tr);
          lastSelectionRef.current = {
            start: offset,
            end: offset,
            afterPath,
            selectedPaths: [],
          };
        },
        isInCodeBlock: () => {
          if (!editor || editor.isDestroyed) return false;
          const { $from, $to } = editor.state.selection;
          return (
            $from.parent.type.name === "codeBlock" ||
            $to.parent.type.name === "codeBlock"
          );
        },
      }),
      [editor],
    );

    return (
      <>
        <div
          ref={shellRef}
          className="composer-rich-shell"
          onMouseOver={(event) => {
            const target = event.target as Element | null;
            const pill = target?.closest<HTMLElement>(
              ".composer-command-pill[data-command-name]",
            );
            if (pill && shellRef.current?.contains(pill)) {
              scheduleCommandHover(pill);
            } else if (hoveredElRef.current) {
              cancelCommandHover();
            }
          }}
          onMouseLeave={cancelCommandHover}
          onMouseDown={cancelCommandHover}
          onPasteCapture={(event) => {
            cancelCommandHover();
            if (props.disabled) return;
            props.onPaste(event);
          }}
          onDragOver={(event) => {
            if (!props.disabled && !dragHasFiles(event.dataTransfer)) {
              event.preventDefault();
            }
          }}
          onKeyDownCapture={(event) => {
            cancelCommandHover();
            if (props.disabled) return;
            const target = event.target as Element | null;
            if (target?.closest("button")) return;
            if (
              composingRef.current ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            ) {
              return;
            }
            if (props.autocomplete["aria-expanded"]) {
              if (
                event.key === "Escape" ||
                event.key === "ArrowDown" ||
                event.key === "ArrowUp" ||
                (event.key === "Enter" && !event.shiftKey) ||
                (event.key === "Tab" &&
                  !event.shiftKey &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.altKey)
              ) {
                event.stopPropagation();
                props.onKeyDown(event);
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.stopPropagation();
              props.onKeyDown(event);
            }
          }}
          onKeyUp={(event) => {
            if (!editor || composingRef.current) return;
            if (
              [
                "ArrowLeft",
                "ArrowRight",
                "ArrowUp",
                "ArrowDown",
                "Home",
                "End",
              ].includes(event.key)
            ) {
              const { from, to } = editor.state.selection;
              const serialized = serializeDocWithSelection(
                editor.state.doc,
                props.references,
                from,
                to,
              );
              lastSelectionRef.current = {
                start: serialized.selectionStart,
                end: serialized.selectionEnd,
                afterPath: serialized.afterPath,
                selectedPaths: serialized.selectedPaths,
              };
              const afterCommandPill =
                editor.state.selection.empty &&
                editor.state.selection.$from.nodeBefore?.type.name ===
                  "commandPill";
              props.onInputState(
                serialized.text,
                afterCommandPill ? -1 : serialized.selectionStart,
              );
            }
          }}
          onClick={(event) => {
            if (!editor || composingRef.current) return;
            const target = event.target as Element | null;
            const cmdPill = target?.closest<HTMLElement>("[data-command-name]");
            if (cmdPill) {
              event.preventDefault();
              const pos = editor.view.posAtDOM(cmdPill, 0);
              if (pos >= 0 && pos < editor.state.doc.content.size) {
                const node = editor.state.doc.nodeAt(pos);
                if (node?.type.name === "commandPill") {
                  editor.view.dispatch(
                    editor.state.tr.setSelection(
                      NodeSelection.create(editor.state.doc, pos),
                    ),
                  );
                  editor.commands.focus();
                  return;
                }
              }
            }
            const pill = target?.closest<HTMLElement>("[data-link-href]");
            if (pill) {
              event.preventDefault();
              const href = pill.dataset.linkHref;
              if ((event.metaKey || event.ctrlKey) && href) {
                if (native) {
                  void invoke("open_external_url", { url: href }).catch(
                    () => undefined,
                  );
                } else {
                  window.open(href, "_blank", "noopener,noreferrer");
                }
                return;
              }
              const pos = editor.view.posAtDOM(pill, 0);
              if (pos >= 0 && pos < editor.state.doc.content.size) {
                const node = editor.state.doc.nodeAt(pos);
                if (node?.type.name === "linkPill") {
                  editor.view.dispatch(
                    editor.state.tr.setSelection(
                      NodeSelection.create(editor.state.doc, pos),
                    ),
                  );
                  editor.commands.focus();
                  return;
                }
              }
            }
            const { from, to } = editor.state.selection;
            const serialized = serializeDocWithSelection(
              editor.state.doc,
              props.references,
              from,
              to,
            );
            lastSelectionRef.current = {
              start: serialized.selectionStart,
              end: serialized.selectionEnd,
              afterPath: serialized.afterPath,
              selectedPaths: serialized.selectedPaths,
            };
            const afterCommandPill =
              editor.state.selection.empty &&
              editor.state.selection.$from.nodeBefore?.type.name ===
                "commandPill";
            props.onInputState(
              serialized.text,
              afterCommandPill ? -1 : serialized.selectionStart,
            );
          }}
          onCompositionStart={() => {
            cancelCommandHover();
            composingRef.current = true;
            props.onCompositionStart();
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            if (!mountedRef.current || !editor || editor.isDestroyed) return;
            const current = propsRef.current;
            if (
              pendingExternalClearRef.current &&
              current.value === "" &&
              current.references.length === 0
            ) {
              pendingExternalClearRef.current = false;
              syncingExternalRef.current = true;
              try {
                const emptyDoc = parseMarkdownToDoc(
                  "",
                  [],
                  current.recognizedCommands,
                  null,
                );
                editor.commands.setContent(emptyDoc, { emitUpdate: false });
                editor.view.dispatch(closeHistory(editor.state.tr));
                lastSerializedSig.current = signature(
                  "",
                  [],
                  current.recognizedCommands,
                  null,
                );
                lastSelectionRef.current = { start: 0, end: 0 };
                collectImageTargets();
              } finally {
                syncingExternalRef.current = false;
              }
              current.onCompositionEnd("", 0);
              return;
            }
            pendingExternalClearRef.current = false;
            const { from, to } = editor.state.selection;
            const serialized = serializeDocWithSelection(
              editor.state.doc,
              current.references,
              from,
              to,
            );
            const caret: InlineSelection = {
              start: serialized.selectionStart,
              end: serialized.selectionEnd,
              afterPath: serialized.afterPath,
              selectedPaths: serialized.selectedPaths,
            };
            const afterCommandPill =
              editor.state.selection.empty &&
              editor.state.selection.$from.nodeBefore?.type.name ===
                "commandPill";
            const triggerOffset = afterCommandPill ? -1 : caret.start;
            const nextTrigger = composerTrigger(serialized.text, triggerOffset);
            const nextActiveCmdStart =
              nextTrigger?.kind === "commands" ? nextTrigger.start : null;
            lastSelectionRef.current = caret;
            const nextSig = signature(
              serialized.text,
              serialized.references,
              current.recognizedCommands,
              nextActiveCmdStart,
            );
            const hasPendingCommandConversion =
              !!current.recognizedCommands?.size &&
              serialized.text.includes("/") &&
              countDocCommandPills(editor.state.doc) !==
                countJsonCommandPills(
                  parseMarkdownToDoc(
                    serialized.text,
                    serialized.references,
                    current.recognizedCommands,
                    nextActiveCmdStart,
                  ),
                );
            lastSerializedSig.current = hasPendingCommandConversion
              ? ""
              : nextSig;
            current.onCompositionEnd(serialized.text, triggerOffset);
            if (!current.disabled) {
              current.onEdit(serialized.text, serialized.references, caret);
            }
          }}
        >
          <EditorContent editor={editor} />
        </div>
        {imageTargets.map(({ entry, target }) =>
          createPortal(props.renderImage(entry), target, entry.path),
        )}
        {hoveredCommand && !props.autocomplete["aria-expanded"] && (
          <ComposerCommandTooltip
            id={tooltipId}
            anchor={hoveredCommand.anchor}
            name={hoveredCommand.name}
            icon={hoveredCommand.icon}
            meta={props.recognizedCommands?.get(hoveredCommand.name)}
            skillInfo={
              hoveredSkillInfo?.name === hoveredCommand.name
                ? hoveredSkillInfo.info
                : undefined
            }
          />
        )}
      </>
    );
  },
);
