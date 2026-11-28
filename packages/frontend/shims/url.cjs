"use strict";
function fileURLToPath(u) {
  const s = typeof u === "string" ? u : String(u.href ?? u);
  if (!s.startsWith("file://")) throw new TypeError("The URL must be of scheme file");
  return decodeURIComponent(s.slice("file://".length).replace(/^localhost/, ""));
}
function pathToFileURL(p) {
  const href = "file://" + encodeURI(String(p)).replace(/\?/g, "%3F").replace(/#/g, "%23");
  return { href, pathname: String(p), protocol: "file:", toString: () => href };
}
const missing = (name) =>
  function () {
    throw new Error(`concolic: url.${name} is not available in the engine`);
  };
module.exports = {
  fileURLToPath,
  pathToFileURL,
  URL: globalThis.URL ?? missing("URL"),
  URLSearchParams: globalThis.URLSearchParams ?? missing("URLSearchParams"),
  parse: missing("parse"),
  format: missing("format"),
  resolve: missing("resolve"),
};
