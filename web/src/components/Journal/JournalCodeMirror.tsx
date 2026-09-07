import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { createController } from "@/components/MemoEditor/Editor/controller";
import { buildEditorExtensions } from "@/components/MemoEditor/Editor/extensions";
import { createFormattingController } from "@/components/MemoEditor/Editor/formatting";
import type { EditorController } from "@/components/MemoEditor/types/editorController";
import "@/components/MemoEditor/Editor/editor.css";

export function JournalCodeMirror({
  content,
  onChange,
  onFiles,
  onSave,
  controllerRef,
}: {
  content: string;
  onChange: (content: string) => void;
  onFiles: (files: File[]) => void;
  onSave: () => void;
  controllerRef: RefObject<EditorController | null>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const props = useRef({ onChange, onFiles, onSave });
  props.current = { onChange, onFiles, onSave };
  useLayoutEffect(() => {
    if (!host.current) return;
    const listeners = new Set<() => void>();
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: content,
        extensions: [
          ...buildEditorExtensions({
            placeholder: "在这里写下今天的想法…",
            memoSuggestions: false,
            getTags: () => [],
            onChange: (text) => props.current.onChange(text),
            onFiles: (files) => props.current.onFiles(files),
            onSubmit: () => props.current.onSave(),
            onUpdate: () => listeners.forEach((listener) => listener()),
          }),
          EditorView.theme({
            "&": { minHeight: "18rem" },
            ".cm-content": { minHeight: "18rem" },
          }),
          EditorView.contentAttributes.of({ "aria-label": "记录 Markdown 正文", "data-journal-editor": "true" }),
        ],
      }),
    });
    view.current = editor;
    controllerRef.current = createController(editor, createFormattingController(editor, listeners));
    return () => {
      editor.destroy();
      view.current = null;
      controllerRef.current = null;
    };
  }, [controllerRef]);
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== content)
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: content } });
  }, [content]);
  return <div ref={host} className="memo-editor-content w-full text-base" />;
}
