/** Renders the small part of Markdown that CHANGELOG.md uses. Everything is escaped first. */
export const escapeHtml = (text) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const inline = (text) =>
  escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export function renderMarkdown(source) {
  const out = [];
  let release = "";
  for (const block of source
    .replaceAll("\r\n", "\n")
    .trim()
    .split(/\n{2,}/)) {
    const heading = /^(#{1,3}) (.+)$/.exec(block);
    if (heading?.[1] === "#") continue; // the page has its own title
    if (heading?.[1] === "##") {
      release = slug(heading[2]);
      out.push(`<h2 id="v${release}">${inline(heading[2])}</h2>`);
    } else if (heading) {
      out.push(`<h3 id="v${release}-${slug(heading[2])}">${inline(heading[2])}</h3>`);
    } else if (block.startsWith("- ")) {
      const items = block
        .split(/\n(?=- )/)
        .map((item) => item.slice(2).replace(/\s*\n\s*/g, " "));
      out.push(`<ul>${items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
    } else {
      out.push(`<p>${inline(block.replace(/\s*\n\s*/g, " "))}</p>`);
    }
  }
  return out.join("\n");
}
