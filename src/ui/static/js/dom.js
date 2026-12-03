export const $ = (id) => document.getElementById(id);

export function cssEscape(value) {
  return String(value).replace(/["\\]/g, "\\$&");
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[char]);
}
