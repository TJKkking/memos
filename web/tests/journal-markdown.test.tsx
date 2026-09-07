import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { JournalMarkdown } from "@/components/Journal/JournalMarkdown";
import { attachmentUids, journalToday } from "@/components/Journal/types";

vi.mock("@/components/Journal/session", () => ({
  useJournalAPI: () => ({ identity: { subscribe: () => () => {}, assert: () => {} }, image: vi.fn() }),
}));

describe("Journal preview isolation", () => {
  it("does not render raw scripts, load external images, or enable task mutations", () => {
    const { container } = render(
      <JournalMarkdown
        content={"# Heading\n\n<script>alert(1)</script>\n\n![private](https://third-party.example/pixel)\n\n- [x] done\n\n#diary @someone"}
      />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "[外部图片：private]" })).toHaveAttribute("rel", "noreferrer noopener");
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByText("#diary @someone")).toBeInTheDocument();
  });
  it("deduplicates protected references and keeps a diary date independent of UTC", () => {
    const id = "12345678-1234-1234-1234-123456789abc";
    expect(attachmentUids(`![x](journal-attachment:${id}) ![x](journal-attachment:${id})`)).toEqual([id]);
    expect(journalToday("Asia/Tokyo", new Date("2026-09-07T23:00:00Z"))).toBe("2026-09-08");
    expect(journalToday("America/Los_Angeles", new Date("2026-09-07T01:00:00Z"))).toBe("2026-09-06");
  });
});
