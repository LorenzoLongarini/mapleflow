import { $ } from "./dom.js";

export function log(message) {
  const node = $("log");
  node.textContent = `${new Date().toLocaleTimeString()} ${message}\n${node.textContent}`.slice(0, 20000);
}

async function copyActivityLog() {
  const node = $("log");
  const text = node.textContent.trimEnd();
  if (!text) {
    log("Activity log is empty.");
    return;
  }
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(text);
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const copied = document.execCommand?.("copy");
    selection?.removeAllRanges();
    if (!copied) {
      node.focus();
      throw new Error("Unable to copy automatically. Press Ctrl+A, then Ctrl+C inside the log.");
    }
  }
  const button = $("copy-log");
  button.textContent = "Copied";
  window.setTimeout(() => { button.textContent = "Copy log"; }, 1400);
}

export function initActivityLog() {
  $("copy-log").onclick = (event) => {
    event.stopPropagation();
    copyActivityLog().catch((error) => log(error.message));
  };
}
