// Svelte lowers bindings and branches before Vite can fold the paid switch. Keep the
// normal sources valid for every host. Project only explicitly marked browser UI
// fragments in the disabled build, before Svelte and TypeScript compilation.
const attribute = /^[ \t]*[\w:-]+=\{\/\* @still-paid \*\/ [^{}\r\n]+\}[ \t]*$/gm;

export const paidMarkup = {
  name: "still-paid-markup",
  enforce: "pre" as const,
  transform(source: string, id: string) {
    const markup = id.endsWith(".svelte") &&
      (id.includes("/packages/core/src/ui/v3/") || id.includes("/packages/ext-chromium/entrypoints/"));
    const navigation = id.endsWith("/packages/ext-chromium/lib/pro-navigation.ts") ||
      id.endsWith("/packages/ext-chromium/entrypoints/first-run/main.ts");
    if ((!markup && !navigation) || !source.includes("@still-")) return;
    const invalid = () => new Error(`Invalid Still paid markup in ${id}`);
    // Markers are paired and cannot nest. The disabled replacement, if any, lives
    // inside the closing HTML comment so ordinary Svelte never renders both versions.
    function project(text: string, open: string, end: string, terminator: string) {
      const parts = text.split(open);
      let code = parts[0]!;
      if (code.includes(end)) throw invalid();
      for (const part of parts.slice(1)) {
        const split = part.indexOf(end);
        const close = terminator ? part.indexOf(terminator, split + end.length) : split + end.length;
        if (split < 0 || close < 0 || part.indexOf(end, split + end.length) !== -1) throw invalid();
        if (/@still-(?:paid|fallback)/.test(part.slice(0, split))) throw invalid();
        const fallback = part.slice(split + end.length, close);
        if (terminator && !fallback.startsWith(" ")) throw invalid();
        code += fallback.trim() + part.slice(close + terminator.length);
      }
      return code;
    }
    let code = markup ? project(source, "<!-- @still-paid -->", "<!-- @still-fallback", "-->") : source;
    if (navigation || id.endsWith("/DesktopPopup.svelte") || id.endsWith("/FirstRunApp.svelte")) {
      code = project(code, "/* @still-paid:start */", "/* @still-paid:end */", "");
    }
    if (markup) code = code.replace(attribute, "");
    if (code.includes("@still-paid") || code.includes("@still-fallback")) throw invalid();
    return { code, map: null };
  },
};
