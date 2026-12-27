import { Editor, fileHandler, type Position } from "@usememos/editor";
import "@usememos/editor/style.css";
import { Button } from "@usememos/ui";
import {
  BoldIcon,
  CodeIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  ListTodoIcon,
  StrikethroughIcon,
  TypeIcon,
} from "lucide-react";
import { type RefObject, useLayoutEffect, useRef } from "react";
import { MEMO_EDITOR_THEME } from "@/lib/memo-markdown";
import { useTranslate } from "@/utils/i18n";

interface Props {
  content: string;
  controllerRef: RefObject<Editor | null>;
  onChange: (content: string) => void;
  onFiles: (files: File[], position?: Position | null) => void;
  onSave: () => void;
}

const actions = [
  ["editor.format.paragraph", TypeIcon, "setParagraph"],
  ["editor.format.heading-1", Heading1Icon, 1],
  ["editor.format.heading-2", Heading2Icon, 2],
  ["editor.format.heading-3", Heading3Icon, 3],
  ["editor.format.bold", BoldIcon, "toggleBold"],
  ["editor.format.italic", ItalicIcon, "toggleItalic"],
  ["editor.format.strikethrough", StrikethroughIcon, "toggleStrike"],
  ["editor.format.bullet-list", ListIcon, "toggleBulletList"],
  ["editor.format.ordered-list", ListOrderedIcon, "toggleOrderedList"],
  ["editor.format.task-list", ListTodoIcon, "toggleTaskList"],
  ["editor.format.code-block", CodeIcon, "toggleCodeBlock"],
] as const;

function promoteUploaded(source: string, confirmed: string): string {
  return source.replace(/journal-pending:([a-f\d-]{36})/gi, (reference, uid) => {
    const uploaded = `journal-attachment:${uid}`;
    return confirmed.includes(uploaded) ? uploaded : reference;
  });
}

export function JournalSourceEditor(props: Props) {
  const { content, controllerRef } = props;
  const t = useTranslate();
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  const replacing = useRef(false);
  useLayoutEffect(() => {
    latest.current = props;
  });

  useLayoutEffect(() => {
    if (!host.current) return;
    // Source mode keeps Markdown verbatim. Do not install the Memo extensions
    // (mentions, tag suggestions, link previews or managed Memo attachments).
    const editor = new Editor({
      element: host.current,
      content: latest.current.content,
      mode: "source",
      placeholder: "在这里写下今天的想法…",
      theme: MEMO_EDITOR_THEME,
      resolveUrl: () => null,
      attributes: { "aria-label": "记录 Markdown 正文", "data-journal-editor": "true" },
      extensions: [
        fileHandler({
          onPaste: ({ files }) => latest.current.onFiles(files),
          onDrop: ({ files, position }) => latest.current.onFiles(files, position),
        }),
      ],
      onSubmit: () => latest.current.onSave(),
    });
    editor.root.style.minHeight = "18rem";
    controllerRef.current = editor;
    // The regular change event waits for the next animation frame. Persist
    // each document change before navigation, preview or Ctrl+S can intervene.
    let previous = editor.state.doc;
    const unsubscribe = editor.on("selectionChange", () => {
      if (previous === editor.state.doc) return;
      previous = editor.state.doc;
      if (replacing.current) return;
      const value = editor.getMarkdown();
      // An image can finish uploading while a Chinese IME is composing.
      // Carry the acknowledgement into the committed text, never overwrite it.
      latest.current.onChange(promoteUploaded(value, latest.current.content));
    });
    return () => {
      unsubscribe();
      editor.destroy();
      controllerRef.current = null;
    };
  }, [controllerRef]);

  useLayoutEffect(() => {
    const editor = controllerRef.current;
    if (!editor || editor.isComposing) return;
    const current = editor.getMarkdown();
    if (current === content) return;
    // Uploaded image references grow by three characters. Keep both ends of
    // the selection in place as the editor's setMarkdown resets it to zero.
    const { anchor, focus } = editor.getSelection();
    const mapped = (position: Position) => {
      const prefix = promoteUploaded(current.slice(0, position.offset), content);
      return { ...position, offset: prefix.length };
    };
    replacing.current = true;
    try {
      editor.setMarkdown(content);
      editor.setSelection({ anchor: mapped(anchor), focus: mapped(focus) });
    } finally {
      replacing.current = false;
    }
  }, [content, controllerRef]);

  return (
    <>
      <div role="toolbar" aria-label="正文格式" className="mb-3 flex flex-wrap gap-0.5">
        {actions.map(([name, Icon, command]) => {
          const label = t(name);
          return (
            <Button
              key={name}
              variant="ghost"
              size="sm"
              icon={<Icon />}
              title={label}
              aria-label={label}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const editor = controllerRef.current;
                if (!editor) return;
                editor.focus();
                if (typeof command === "number") editor.commands.toggleHeading({ level: command });
                else editor.commands[command]();
              }}
            />
          );
        })}
      </div>
      <div ref={host} className="w-full cursor-text" />
    </>
  );
}
