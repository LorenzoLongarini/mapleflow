import { clampClip } from "../../core/clipEdits.js";
import { ToolError } from "../../core/errors.js";
import {
  createCrop,
  createTextStyle,
  createTransform,
  type AnimPair,
  type Clip,
  type Crop,
  type KeyframeTrack,
  type Rgba,
  type TextStyle,
  type Transform
} from "../../core/types.js";
import {
  arrayValue,
  assertNonNegative,
  assertPositive,
  interpolation,
  intValue,
  numberValue,
  objectValue,
  optionalInt,
  optionalNumber,
  stringValue
} from "./args.js";

export function applyClipProperties(clip: Clip, args: Record<string, unknown>): void {
  const durationFrames = optionalInt(args.durationFrames, "durationFrames");
  const trimStartFrame = optionalInt(args.trimStartFrame, "trimStartFrame");
  const trimEndFrame = optionalInt(args.trimEndFrame, "trimEndFrame");
  const speed = optionalNumber(args.speed, "speed");
  const volume = optionalNumber(args.volume, "volume");
  const opacity = optionalNumber(args.opacity, "opacity");
  if (durationFrames !== undefined) {
    assertPositive(durationFrames, "durationFrames");
    clip.durationFrames = durationFrames;
  }
  if (trimStartFrame !== undefined) {
    assertNonNegative(trimStartFrame, "trimStartFrame");
    clip.trimStartFrame = trimStartFrame;
  }
  if (trimEndFrame !== undefined) {
    assertNonNegative(trimEndFrame, "trimEndFrame");
    clip.trimEndFrame = trimEndFrame;
  }
  if (speed !== undefined) {
    if (speed <= 0) throw new ToolError("speed must be > 0");
    clip.speed = speed;
  }
  if (volume !== undefined) {
    if (volume < 0 || volume > 8) throw new ToolError("volume must be between 0 and 8");
    clip.volume = volume;
    clip.volumeTrack = undefined;
  }
  if (opacity !== undefined) {
    if (opacity < 0 || opacity > 1) throw new ToolError("opacity must be between 0 and 1");
    clip.opacity = opacity;
    clip.opacityTrack = undefined;
  }
  const fadeInFrames = optionalInt(args.fadeInFrames, "fadeInFrames");
  const fadeOutFrames = optionalInt(args.fadeOutFrames, "fadeOutFrames");
  if (fadeInFrames !== undefined) {
    assertNonNegative(fadeInFrames, "fadeInFrames");
    clip.fadeInFrames = fadeInFrames;
  }
  if (fadeOutFrames !== undefined) {
    assertNonNegative(fadeOutFrames, "fadeOutFrames");
    clip.fadeOutFrames = fadeOutFrames;
  }
  if (args.fadeInInterpolation !== undefined) clip.fadeInInterpolation = interpolation(args.fadeInInterpolation);
  if (args.fadeOutInterpolation !== undefined) clip.fadeOutInterpolation = interpolation(args.fadeOutInterpolation);
  if (args.transform !== undefined) clip.transform = transformFromArgs(args.transform, clip.transform);
  if (args.crop !== undefined) {
    clip.crop = cropFromArgs(args.crop, clip.crop);
    clip.cropTrack = undefined;
  }
  if (args.content !== undefined) clip.textContent = stringValue(args.content, "content");
  const styleFields = ["fontName", "fontSize", "color", "alignment", "box", "shadow", "outline"];
  if (styleFields.some((field) => args[field] !== undefined)) {
    clip.textStyle = {
      ...createTextStyle(clip.textStyle),
      ...textStyleFromArgs(args, clip.textStyle)
    };
  }
  clampClip(clip);
}

export function setClipKeyframes(clip: Clip, property: string, rows: unknown[]): void {
  switch (property) {
    case "volume":
      clip.volumeTrack = numberKeyframes(rows, property);
      break;
    case "opacity":
      clip.opacityTrack = numberKeyframes(rows, property);
      break;
    case "rotation":
      clip.rotationTrack = numberKeyframes(rows, property);
      break;
    case "position":
      clip.positionTrack = pairKeyframes(rows, property);
      break;
    case "scale":
      clip.scaleTrack = pairKeyframes(rows, property);
      break;
    case "crop":
      clip.cropTrack = cropKeyframes(rows, property);
      break;
    default:
      throw new ToolError(`Unsupported keyframe property: ${property}`);
  }
}

function numberKeyframes(rows: unknown[], pathLabel: string): KeyframeTrack<number> | undefined {
  const keyframes = rows.map((row, index) => {
    const values = arrayValue(row, `${pathLabel}[${index}]`);
    return {
      frame: intValue(values[0], `${pathLabel}[${index}][0]`),
      value: numberValue(values[1], `${pathLabel}[${index}][1]`),
      interpolationOut: interpolation(values[2])
    };
  });
  return keyframes.length ? { keyframes: keyframes.sort((a, b) => a.frame - b.frame) } : undefined;
}

function pairKeyframes(rows: unknown[], pathLabel: string): KeyframeTrack<AnimPair> | undefined {
  const keyframes = rows.map((row, index) => {
    const values = arrayValue(row, `${pathLabel}[${index}]`);
    return {
      frame: intValue(values[0], `${pathLabel}[${index}][0]`),
      value: { a: numberValue(values[1], `${pathLabel}[${index}][1]`), b: numberValue(values[2], `${pathLabel}[${index}][2]`) },
      interpolationOut: interpolation(values[3])
    };
  });
  return keyframes.length ? { keyframes: keyframes.sort((a, b) => a.frame - b.frame) } : undefined;
}

function cropKeyframes(rows: unknown[], pathLabel: string): KeyframeTrack<Crop> | undefined {
  const keyframes = rows.map((row, index) => {
    const values = arrayValue(row, `${pathLabel}[${index}]`);
    return {
      frame: intValue(values[0], `${pathLabel}[${index}][0]`),
      value: createCrop({
        top: numberValue(values[1], `${pathLabel}[${index}][1]`),
        right: numberValue(values[2], `${pathLabel}[${index}][2]`),
        bottom: numberValue(values[3], `${pathLabel}[${index}][3]`),
        left: numberValue(values[4], `${pathLabel}[${index}][4]`)
      }),
      interpolationOut: interpolation(values[5])
    };
  });
  return keyframes.length ? { keyframes: keyframes.sort((a, b) => a.frame - b.frame) } : undefined;
}

export function transformFromArgs(value: unknown, fallback: Transform): Transform {
  if (value === undefined) return fallback;
  const input = objectValue(value, "transform");
  return createTransform({
    ...fallback,
    centerX: optionalNumber(input.centerX, "transform.centerX") ?? fallback.centerX,
    centerY: optionalNumber(input.centerY, "transform.centerY") ?? fallback.centerY,
    width: optionalNumber(input.width, "transform.width") ?? fallback.width,
    height: optionalNumber(input.height, "transform.height") ?? fallback.height,
    rotation: optionalNumber(input.rotation, "transform.rotation") ?? fallback.rotation,
    flipHorizontal: input.flipHorizontal === undefined ? fallback.flipHorizontal : Boolean(input.flipHorizontal),
    flipVertical: input.flipVertical === undefined ? fallback.flipVertical : Boolean(input.flipVertical)
  });
}

export function textStyleFromArgs(args: Record<string, unknown>, base?: Partial<TextStyle>): TextStyle {
  const style = createTextStyle(base);
  if (args.fontName !== undefined) style.fontName = stringValue(args.fontName, "fontName");
  if (args.fontSize !== undefined) style.fontSize = numberValue(args.fontSize, "fontSize");
  if (args.color !== undefined) style.color = rgbaFromHex(stringValue(args.color, "color"));
  if (args.alignment !== undefined) {
    const alignment = stringValue(args.alignment, "alignment");
    if (!["left", "center", "right"].includes(alignment)) throw new ToolError("alignment must be left, center, or right");
    style.alignment = alignment as TextStyle["alignment"];
  }
  if (args.shadow !== undefined) style.shadow.enabled = booleanValue(args.shadow, "shadow");
  if (args.outline !== undefined) {
    if (args.outline === false) {
      style.border.enabled = false;
    } else {
      style.border = { enabled: true, color: rgbaFromHex(stringValue(args.outline, "outline")) };
    }
  }
  if (args.box !== undefined) applyTextBox(style, args.box);
  return style;
}

/** `false` removes the box; an object turns it on and changes only the fields it names. */
function applyTextBox(style: TextStyle, value: unknown): void {
  if (value === false) {
    style.background.enabled = false;
    return;
  }
  const box = objectValue(value, "box");
  const wasEnabled = style.background.enabled;
  style.background.enabled = true;
  if (box.color !== undefined) {
    style.background.color = rgbaFromHex(stringValue(box.color, "box.color"));
  } else if (!wasEnabled) {
    // The stored default is the editor's translucent black; a box asked for without a colour is solid.
    style.background.color = { r: 0, g: 0, b: 0, a: 1 };
  }
  const opacity = optionalNumber(box.opacity, "box.opacity");
  if (opacity !== undefined) {
    if (opacity < 0 || opacity > 1) throw new ToolError("box.opacity must be between 0 and 1");
    style.background.color = { ...style.background.color, a: opacity };
  }
  for (const key of ["paddingX", "paddingY", "radius"] as const) {
    const size = optionalNumber(box[key], `box.${key}`);
    if (size === undefined) continue;
    assertNonNegative(size, `box.${key}`);
    style.background[key] = size;
  }
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ToolError(`${label} must be true or false`);
  return value;
}

function rgbaFromHex(hex: string): Rgba {
  const cleaned = hex.trim().replace(/^#/, "");
  const full = cleaned.length === 3
    ? cleaned.split("").map((char) => char + char).join("")
    : cleaned;
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(full)) {
    throw new ToolError(`Invalid color '${hex}'. Expected #RRGGBB or #RRGGBBAA.`);
  }
  return {
    r: Number.parseInt(full.slice(0, 2), 16) / 255,
    g: Number.parseInt(full.slice(2, 4), 16) / 255,
    b: Number.parseInt(full.slice(4, 6), 16) / 255,
    a: full.length === 8 ? Number.parseInt(full.slice(6, 8), 16) / 255 : 1
  };
}

function cropFromArgs(value: unknown, fallback: Crop): Crop {
  const input = objectValue(value, "crop");
  const crop = createCrop({
    left: optionalNumber(input.left, "crop.left") ?? fallback.left,
    top: optionalNumber(input.top, "crop.top") ?? fallback.top,
    right: optionalNumber(input.right, "crop.right") ?? fallback.right,
    bottom: optionalNumber(input.bottom, "crop.bottom") ?? fallback.bottom
  });
  for (const [edge, amount] of Object.entries(crop)) {
    if (amount < 0 || amount >= 1) throw new ToolError(`crop.${edge} must be between 0 and 1`);
  }
  if (crop.left + crop.right >= 0.98) throw new ToolError("crop left + right must leave at least 2% visible");
  if (crop.top + crop.bottom >= 0.98) throw new ToolError("crop top + bottom must leave at least 2% visible");
  return crop;
}
