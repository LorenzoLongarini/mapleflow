import { ToolError } from "../../core/errors.js";
import type { FrameRange } from "../../core/timeline.js";
import { clipTypes, type ClipType, type Interpolation } from "../../core/types.js";

export function objectValue(value: unknown, pathLabel: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ToolError(`${pathLabel} must be an object`);
  return value as Record<string, unknown>;
}

export function objectArray(value: unknown, pathLabel: string): Array<Record<string, unknown>> {
  return arrayValue(value, pathLabel).map((entry, index) => objectValue(entry, `${pathLabel}[${index}]`));
}

export function arrayValue(value: unknown, pathLabel: string): unknown[] {
  if (!Array.isArray(value)) throw new ToolError(`${pathLabel} must be an array`);
  return value;
}

export function stringArray(value: unknown, pathLabel: string): string[] {
  return arrayValue(value, pathLabel).map((entry, index) => stringValue(entry, `${pathLabel}[${index}]`));
}

export function numberArray(value: unknown, pathLabel: string): number[] {
  return arrayValue(value, pathLabel).map((entry, index) => numberValue(entry, `${pathLabel}[${index}]`));
}

export function stringValue(value: unknown, pathLabel: string): string {
  if (typeof value !== "string" || value.length === 0) throw new ToolError(`${pathLabel} must be a non-empty string`);
  return value;
}

export function optionalString(value: unknown, pathLabel: string): string | undefined {
  if (value === undefined) return undefined;
  return stringValue(value, pathLabel);
}

export function numberValue(value: unknown, pathLabel: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ToolError(`${pathLabel} must be a finite number`);
  return value;
}

export function optionalNumber(value: unknown, pathLabel: string): number | undefined {
  if (value === undefined) return undefined;
  return numberValue(value, pathLabel);
}

export function intValue(value: unknown, pathLabel: string): number {
  const number = numberValue(value, pathLabel);
  if (!Number.isInteger(number)) throw new ToolError(`${pathLabel} must be an integer`);
  return number;
}

export function optionalInt(value: unknown, pathLabel: string): number | undefined {
  if (value === undefined) return undefined;
  return intValue(value, pathLabel);
}

export function assertNonNegative(value: number, pathLabel: string): void {
  if (value < 0) throw new ToolError(`${pathLabel} must be >= 0`);
}

export function assertPositive(value: number, pathLabel: string): void {
  if (value < 1) throw new ToolError(`${pathLabel} must be >= 1`);
}

export function clipTypeValue(value: unknown, pathLabel: string): ClipType {
  if (typeof value === "string" && (clipTypes as readonly string[]).includes(value)) return value as ClipType;
  throw new ToolError(`${pathLabel} must be one of ${clipTypes.join(", ")}`);
}

export function frameRanges(value: unknown, pathLabel: string): FrameRange[] {
  return arrayValue(value, pathLabel).map((row, index) => {
    const tuple = arrayValue(row, `${pathLabel}[${index}]`);
    const start = numberValue(tuple[0], `${pathLabel}[${index}][0]`);
    const end = numberValue(tuple[1], `${pathLabel}[${index}][1]`);
    if (end <= start) throw new ToolError(`${pathLabel}[${index}]: end must be greater than start`);
    return { start, end };
  });
}

export function interpolation(value: unknown): Interpolation {
  if (value === undefined) return "smooth";
  if (value === "linear" || value === "hold" || value === "smooth") return value;
  throw new ToolError("interpolation must be linear, hold, or smooth");
}
