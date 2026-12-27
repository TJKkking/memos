import { useEffect, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { useJournalAPI } from "./session";
import type { JournalImageDraft } from "./types";

const reference = /^(journal-attachment|journal-pending):([a-f\d-]{36})$/i;

function JournalImage({ src, alt, images }: { src: string; alt: string; images: JournalImageDraft[] }) {
  const api = useJournalAPI();
  const [url, setURL] = useState("");
  const [error, setError] = useState("");
  const match = reference.exec(src);
  const uid = match?.[2] ?? "";
  const local = images.find((image) => image.uid === uid)?.blob;
  useEffect(() => {
    let active = true;
    let objectURL = "";
    setURL("");
    setError("");
    if (!uid) return;
    const unsubscribe = api.identity.subscribe(() => {
      active = false;
      URL.revokeObjectURL(objectURL);
      setURL("");
    });
    (local ? Promise.resolve(local) : api.image(uid))
      .then((blob) => {
        api.identity.assert();
        if (active) {
          objectURL = URL.createObjectURL(blob);
          setURL(objectURL);
        }
      })
      .catch(() => {
        if (active) setError("图片暂时无法读取，请联网后重新打开。");
      });
    return () => {
      active = false;
      URL.revokeObjectURL(objectURL);
      unsubscribe();
    };
  }, [api, uid, local]);
  if (!match) {
    const external = /^https?:\/\//i.test(src) ? src : "";
    return external ? (
      <a href={external} target="_blank" rel="noreferrer noopener">
        [外部图片：{alt || "主动打开"}]
      </a>
    ) : (
      <span>[不支持的图片引用]</span>
    );
  }
  if (!url) return <span className="mu-body text-mu-text-secondary">{error || `正在读取图片 ${alt}…`}</span>;
  return <img className="my-3 max-h-[36rem] max-w-full rounded-mu-lg object-contain" src={url} alt={alt} />;
}

export function journalURLTransform(url: string): string {
  return reference.test(url) ? url : defaultUrlTransform(url);
}

// No raw HTML plugin, interactive tasks, tag parser or mention resolver. The
// renderer cannot mutate Memo data or issue third-party image requests.
export function JournalMarkdown({ content, images = [] }: { content: string; images?: JournalImageDraft[] }) {
  return (
    <div className="journal-markdown leading-7 break-words space-y-3 [&_h1]:mu-heading [&_h2]:mu-heading [&_h3]:mu-label [&_h1]:font-medium [&_h2]:font-medium [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:list-decimal [&_ol]:pl-6 [&_pre]:overflow-auto [&_pre]:rounded-mu-lg [&_pre]:bg-mu-well [&_pre]:p-4 [&_code]:font-mono [&_blockquote]:border-l-2 [&_blockquote]:pl-4 [&_a]:text-mu-accent [&_a]:underline [&_table]:w-full [&_td]:border [&_td]:p-2 [&_th]:border [&_th]:p-2">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        skipHtml
        urlTransform={journalURLTransform}
        components={{
          img: ({ src, alt }) => <JournalImage src={typeof src === "string" ? src : ""} alt={alt ?? ""} images={images} />,
          input: ({ checked }) => <input type="checkbox" checked={checked} disabled readOnly aria-label="只读任务" />,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
