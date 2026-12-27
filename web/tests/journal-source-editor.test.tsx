import { fireEvent, render, screen } from "@testing-library/react";
import type { Editor } from "@usememos/editor";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { JournalSourceEditor } from "@/components/Journal/JournalSourceEditor";

vi.mock("@/utils/i18n", () => ({ useTranslate: () => (key: string) => key }));

function mount(content = "") {
  const controllerRef = createRef<Editor>();
  const props = { controllerRef, onChange: vi.fn(), onSave: vi.fn(), onFiles: vi.fn(), content };
  const result = render(<JournalSourceEditor {...props} />);
  const editor = controllerRef.current!;
  return { ...result, props, editor, root: editor.root };
}

describe("Journal Markdown source", () => {
  it("makes the empty writing surface editable and reports changes before the next frame", () => {
    const { editor, root, props, unmount } = mount();
    expect(root).toHaveAttribute("aria-label", "记录 Markdown 正文");
    expect(root.style.minHeight).toBe("18rem");
    editor.commands.insertMarkdown("日记 #私密 @someone");
    expect(props.onChange).toHaveBeenLastCalledWith("日记 #私密 @someone");
    editor.commands.undo();
    expect(props.onChange).toHaveBeenLastCalledWith("");
    unmount();
    expect(props.controllerRef.current).toBeNull();
  });

  it("formats the live selection and saves via Ctrl+Enter without creating a new line", () => {
    const { editor, root, props } = mount("今天");
    editor.commands.selectAll();
    fireEvent.click(screen.getByRole("button", { name: "editor.format.bold" }));
    expect(props.onChange).toHaveBeenCalledWith("**今天**");
    fireEvent.keyDown(root, { key: "Enter", ctrlKey: true });
    expect(props.onSave).toHaveBeenCalledOnce();
    expect(editor.getMarkdown()).toBe("**今天**");
  });

  it.each(["paste", "drop"])("passes a %s image to the journal uploader", (eventType) => {
    const { root, props, editor } = mount("![remote](https://example.org/remote.jpg)");
    const file = new File(["png"], "image.png", { type: "image/png" });
    const event = new Event(eventType, { bubbles: true, cancelable: true });
    Object.defineProperty(event, eventType === "paste" ? "clipboardData" : "dataTransfer", {
      value: { files: [file], types: ["Files"], items: [{ kind: "file", getAsFile: () => file }], getData: () => "" },
    });
    root.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(props.onFiles.mock.calls[0][0]).toEqual([file]);
    expect(root.querySelector("img")).toBeNull();
    expect(editor.getMarkdown()).toBe(props.content);
  });

  it("keeps the caret after an image becomes a protected reference", () => {
    const id = "12345678-1234-1234-1234-123456789abc";
    const { editor, props, rerender } = mount(`![photo](journal-pending:${id})\n文字`);
    editor.commands.focus("end");
    const content = props.content.replace("journal-pending:", "journal-attachment:");
    rerender(<JournalSourceEditor {...props} content={content} />);
    expect(editor.getSelection().focus.offset).toBe(content.length);
    expect(props.onChange).not.toHaveBeenCalled();
  });
});
