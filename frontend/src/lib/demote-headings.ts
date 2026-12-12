/**
 * Lower every `h1` of untrusted markup to `tag`, because the page owns the only
 * `h1`. It works on an inert document, so attribute values that look like tags
 * stay attribute values. Call it before `DOMPurify.sanitize`: sanitized HTML is
 * the final string and is never edited.
 */
export function demoteHeadings(rawHtml: string, tag: "h2" | "h3", attributes: Record<string, string> = {}): string {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  for (const heading of doc.querySelectorAll("h1")) {
    const next = doc.createElement(tag);
    for (const { name, value } of heading.attributes) {
      if (name === "id" || name === "class" || name === "title") next.setAttribute(name, value);
    }
    for (const [name, value] of Object.entries(attributes)) next.setAttribute(name, value);
    next.append(...heading.childNodes);
    heading.replaceWith(next);
  }
  return doc.body.innerHTML;
}
