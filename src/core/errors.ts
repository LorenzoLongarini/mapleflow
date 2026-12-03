/**
 * A request the editor cannot carry out: malformed arguments, an unknown id or
 * an edit the timeline does not allow. The message goes back to the caller
 * (MCP client or UI) unchanged, so it should say what to correct.
 */
export class ToolError extends Error {}
