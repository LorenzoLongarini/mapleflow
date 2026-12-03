/**
 * Project IDs are UUIDs, and a timeline read used to spend most of its tokens
 * repeating them: 36 characters for every clip, its media and its link group.
 * The MCP surface therefore speaks in unique prefixes, the way `git` shortens
 * commit hashes. Nothing is stored: a short ID is resolved against the IDs the
 * project holds at the moment of the call, and full IDs keep working.
 */

const minimumHexLength = 8;
/** A UUID, optionally behind a scheme such as `text:` or `captions:`. */
const abbreviablePattern = /^(?:[a-z]+:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class AmbiguousIdError extends Error {
  constructor(prefix: string, matches: number) {
    super(`ID '${prefix}' matches ${matches} items. Read get_timeline or get_media again and pass a longer ID.`);
  }
}

export class IdIndex {
  private readonly shortByFull = new Map<string, string>();
  private readonly sorted: string[];

  constructor(ids: Iterable<string>) {
    this.sorted = [...new Set(ids)].filter((id) => abbreviablePattern.test(id)).sort();
    this.sorted.forEach((id, index) => {
      const sharedWithNeighbours = Math.max(
        index > 0 ? commonPrefixLength(id, this.sorted[index - 1]) : 0,
        index < this.sorted.length - 1 ? commonPrefixLength(id, this.sorted[index + 1]) : 0
      );
      let length = Math.max(schemeLength(id) + minimumHexLength, sharedWithNeighbours + 1);
      if (id[length - 1] === "-") length += 1;
      this.shortByFull.set(id, id.slice(0, length));
    });
  }

  /** The abbreviated form of a known ID; anything else is returned untouched. */
  shorten(value: string): string {
    return this.shortByFull.get(value) ?? value;
  }

  /**
   * The full ID for a unique prefix. Unknown values pass through so the tool
   * itself reports "not found" with its usual message.
   */
  expand(value: string): string {
    if (this.shortByFull.has(value) || value.length < minimumHexLength) return value;
    const matches = this.sorted.filter((id) => id.startsWith(value));
    if (matches.length > 1) throw new AmbiguousIdError(value, matches.length);
    return matches[0] ?? value;
  }
}

/** Argument names that carry project IDs. Only these are expanded, never free text. */
const idKeys = new Set([
  "clipId",
  "clipIds",
  "mediaRef",
  "assetIds",
  "folderId",
  "folderIds",
  "parentFolderId",
  "captionGroupId"
]);

/** Expands abbreviated IDs in tool arguments, in place of the values the model sent. */
export function expandIds<T>(value: T, index: IdIndex): T {
  return mapValue(value, (key, text) => (key !== undefined && idKeys.has(key) ? index.expand(text) : text)) as T;
}

/** Abbreviates every known ID in a tool result, whatever field it sits in. */
export function shortenIds<T>(value: T, index: IdIndex): T {
  return mapValue(value, (_key, text) => index.shorten(text)) as T;
}

function mapValue(
  value: unknown,
  transform: (key: string | undefined, text: string) => string,
  key?: string
): unknown {
  if (typeof value === "string") return transform(key, value);
  if (Array.isArray(value)) return value.map((item) => mapValue(item, transform, key));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [childKey, mapValue(child, transform, childKey)])
    );
  }
  return value;
}

function schemeLength(id: string): number {
  return id.indexOf(":") + 1;
}

function commonPrefixLength(left: string, right: string): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) length += 1;
  return length;
}
