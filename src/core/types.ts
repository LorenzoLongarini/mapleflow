export const clipTypes = ["video", "audio", "image", "text", "lottie"] as const;
export type ClipType = (typeof clipTypes)[number];

export type Interpolation = "linear" | "hold" | "smooth";

export interface Timeline {
  fps: number;
  width: number;
  height: number;
  /** Solid color shown wherever no visual layer covers the project canvas. */
  backgroundColor: string;
  settingsConfigured: boolean;
  tracks: Track[];
}

export interface Track {
  id: string;
  type: ClipType;
  muted: boolean;
  hidden: boolean;
  syncLocked: boolean;
  clips: Clip[];
  displayHeight: number;
}

export interface Clip {
  id: string;
  mediaRef: string;
  mediaType: ClipType;
  sourceClipType: ClipType;
  startFrame: number;
  durationFrames: number;
  trimStartFrame: number;
  trimEndFrame: number;
  speed: number;
  volume: number;
  fadeInFrames: number;
  fadeOutFrames: number;
  fadeInInterpolation: Interpolation;
  fadeOutInterpolation: Interpolation;
  opacity: number;
  transform: Transform;
  /** Values captured when the clip is created, used by the inspector Reset control. */
  initialOpacity: number;
  initialTransform: Transform;
  crop: Crop;
  linkGroupId?: string;
  /** User-created edit group: its clips are selected and moved as one unit. */
  editGroupId?: string;
  captionGroupId?: string;
  generatedRole?: string;
  sourceClipId?: string;
  textContent?: string;
  textStyle?: TextStyle;
  opacityTrack?: KeyframeTrack<number>;
  positionTrack?: KeyframeTrack<AnimPair>;
  scaleTrack?: KeyframeTrack<AnimPair>;
  rotationTrack?: KeyframeTrack<number>;
  cropTrack?: KeyframeTrack<Crop>;
  volumeTrack?: KeyframeTrack<number>;
  effects?: Effect[];
}

export interface Transform {
  centerX: number;
  centerY: number;
  width: number;
  height: number;
  rotation: number;
  flipHorizontal: boolean;
  flipVertical: boolean;
}

export interface Crop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Keyframe<T> {
  frame: number;
  value: T;
  interpolationOut: Interpolation;
}

export interface KeyframeTrack<T> {
  keyframes: Keyframe<T>[];
}

export interface AnimPair {
  a: number;
  b: number;
}

export interface Effect {
  id: string;
  type: string;
  enabled: boolean;
  params: Record<string, EffectParam>;
}

export interface EffectParam {
  value?: number;
  string?: string;
  track?: KeyframeTrack<number>;
}

export interface TextStyle {
  fontName: string;
  fontSize: number;
  fontScale: number;
  color: Rgba;
  alignment: "left" | "center" | "right";
  shadow: TextShadow;
  background: TextBox;
  border: Fill;
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface TextShadow {
  enabled: boolean;
  color: Rgba;
  offsetX: number;
  offsetY: number;
  blur: number;
}

export interface Fill {
  enabled: boolean;
  color: Rgba;
}

/**
 * The box behind a text. It hugs the lines of text, grown by the padding on
 * each side; all three sizes are in project pixels, like the font size.
 */
export interface TextBox extends Fill {
  paddingX: number;
  paddingY: number;
  radius: number;
}

export interface MediaManifest {
  version: number;
  entries: MediaManifestEntry[];
  folders: MediaFolder[];
}

export interface MediaManifestEntry {
  id: string;
  name: string;
  type: ClipType;
  source: MediaSource;
  duration: number;
  generationInput?: GenerationInput;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceFPS?: number;
  hasAudio?: boolean;
  /** True when an image asset contains multiple timed frames, such as animated WebP. */
  animated?: boolean;
  animationFrameCount?: number;
  folderId?: string;
  cachedRemoteURL?: string;
  cachedRemoteURLExpiresAt?: string;
  /** Pre-rendered video proxy (relative to the project package), e.g. for lottie stickers. */
  proxyRelativePath?: string;
  /** Editable speech-to-text source retained as a first-class media item. */
  transcriptSegments?: Array<{ start: number; end: number; text: string }>;
}

export type MediaSource =
  | { external: { absolutePath: string } }
  | { project: { relativePath: string } };

export interface MediaFolder {
  id: string;
  name: string;
  parentFolderId?: string;
}

export interface GenerationInput {
  prompt: string;
  model: string;
  duration: number;
  aspectRatio: string;
  resolution?: string;
  quality?: string;
  imageURLs?: string[];
  numImages?: number;
  voice?: string;
  lyrics?: string;
  styleInstructions?: string;
  instrumental?: boolean;
  generateAudio?: boolean;
  referenceImageURLs?: string[];
  referenceVideoURLs?: string[];
  referenceAudioURLs?: string[];
  imageURLAssetIds?: string[];
  referenceImageAssetIds?: string[];
  referenceVideoAssetIds?: string[];
  referenceAudioAssetIds?: string[];
  createdAt?: string;
}

export interface ProjectPackageContents {
  timeline: Timeline;
  manifest?: MediaManifest;
  generationLog?: unknown;
}

type TransformInput = Partial<Transform> & { x?: number; y?: number };
type ClipInput = Omit<Partial<Clip>, "transform" | "crop" | "textStyle"> &
  Pick<Clip, "mediaRef" | "startFrame" | "durationFrames"> & {
    transform?: TransformInput;
    crop?: Partial<Crop>;
    textStyle?: Partial<TextStyle>;
  };

export function createTimeline(input: Partial<Timeline> = {}): Timeline {
  return {
    fps: input.fps ?? 30,
    width: input.width ?? 1920,
    height: input.height ?? 1080,
    backgroundColor: normalizeTimelineBackgroundColor(input.backgroundColor),
    settingsConfigured: input.settingsConfigured ?? false,
    tracks: input.tracks?.map(createTrack) ?? []
  };
}

function normalizeTimelineBackgroundColor(value: string | undefined): string {
  const raw = value?.trim() ?? "#000000";
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex.toLowerCase()}` : "#000000";
}

export function createTrack(input: Partial<Track> & Pick<Track, "type">): Track {
  return {
    id: input.id ?? crypto.randomUUID(),
    type: input.type,
    muted: input.muted ?? false,
    hidden: input.hidden ?? false,
    syncLocked: input.syncLocked ?? true,
    clips: input.clips?.map(createClip) ?? [],
    displayHeight: input.displayHeight ?? 50
  };
}

export function createClip(input: ClipInput): Clip {
  const mediaType = input.mediaType ?? "video";
  return {
    id: input.id ?? crypto.randomUUID(),
    mediaRef: input.mediaRef,
    mediaType,
    sourceClipType: input.sourceClipType ?? mediaType,
    startFrame: input.startFrame,
    durationFrames: input.durationFrames,
    trimStartFrame: input.trimStartFrame ?? 0,
    trimEndFrame: input.trimEndFrame ?? 0,
    speed: input.speed ?? 1.0,
    volume: input.volume ?? 1.0,
    fadeInFrames: input.fadeInFrames ?? 0,
    fadeOutFrames: input.fadeOutFrames ?? 0,
    fadeInInterpolation: input.fadeInInterpolation ?? "linear",
    fadeOutInterpolation: input.fadeOutInterpolation ?? "linear",
    opacity: input.opacity ?? 1.0,
    transform: createTransform(input.transform),
    initialOpacity: input.initialOpacity ?? input.opacity ?? 1.0,
    initialTransform: createTransform(input.initialTransform ?? input.transform),
    crop: createCrop(input.crop),
    linkGroupId: input.linkGroupId,
    editGroupId: input.editGroupId,
    captionGroupId: input.captionGroupId,
    generatedRole: input.generatedRole,
    sourceClipId: input.sourceClipId,
    textContent: input.textContent,
    textStyle: input.textStyle ? createTextStyle(input.textStyle) : undefined,
    opacityTrack: normalizeTrack(input.opacityTrack),
    positionTrack: normalizeTrack(input.positionTrack),
    scaleTrack: normalizeTrack(input.scaleTrack),
    rotationTrack: normalizeTrack(input.rotationTrack),
    cropTrack: normalizeTrack(input.cropTrack),
    volumeTrack: normalizeTrack(input.volumeTrack),
    effects: input.effects?.map(createEffect)
  };
}

export function createTransform(input: TransformInput = {}): Transform {
  const width = input.width ?? 1;
  const height = input.height ?? 1;
  return {
    centerX: input.centerX ?? (input.x === undefined ? 0.5 : input.x + width / 2),
    centerY: input.centerY ?? (input.y === undefined ? 0.5 : input.y + height / 2),
    width,
    height,
    rotation: input.rotation ?? 0,
    flipHorizontal: input.flipHorizontal ?? false,
    flipVertical: input.flipVertical ?? false
  };
}

export function createCrop(input: Partial<Crop> = {}): Crop {
  return {
    left: input.left ?? 0,
    top: input.top ?? 0,
    right: input.right ?? 0,
    bottom: input.bottom ?? 0
  };
}

export function createTextStyle(input: Partial<TextStyle> = {}): TextStyle {
  return {
    fontName: input.fontName ?? "Arial",
    fontSize: input.fontSize ?? 96,
    fontScale: input.fontScale ?? 1.0,
    color: createRgba(input.color),
    alignment: input.alignment ?? "center",
    shadow: {
      enabled: input.shadow?.enabled ?? true,
      color: createRgba(input.shadow?.color ?? { r: 0, g: 0, b: 0, a: 0.6 }),
      offsetX: input.shadow?.offsetX ?? 0,
      offsetY: input.shadow?.offsetY ?? -2,
      blur: input.shadow?.blur ?? 6
    },
    background: {
      enabled: input.background?.enabled ?? false,
      color: createRgba(input.background?.color ?? { r: 0, g: 0, b: 0, a: 0.6 }),
      paddingX: Math.max(0, input.background?.paddingX ?? 0),
      paddingY: Math.max(0, input.background?.paddingY ?? 0),
      radius: Math.max(0, input.background?.radius ?? 0)
    },
    border: {
      enabled: input.border?.enabled ?? false,
      color: createRgba(input.border?.color ?? { r: 0, g: 0, b: 0, a: 1 })
    }
  };
}

export function createRgba(input: Partial<Rgba> = {}): Rgba {
  return {
    r: input.r ?? 1,
    g: input.g ?? 1,
    b: input.b ?? 1,
    a: input.a ?? 1
  };
}

export function createMediaManifest(input: Partial<MediaManifest> = {}): MediaManifest {
  return {
    version: input.version ?? 2,
    entries: input.entries ?? [],
    folders: input.folders ?? []
  };
}

function createEffect(input: Partial<Effect> & Pick<Effect, "type">): Effect {
  return {
    id: input.id ?? crypto.randomUUID(),
    type: input.type,
    enabled: input.enabled ?? true,
    params: input.params ?? {}
  };
}

function normalizeTrack<T>(track: KeyframeTrack<T> | undefined): KeyframeTrack<T> | undefined {
  if (!track) return undefined;
  return {
    keyframes: [...track.keyframes]
      .map((kf) => ({ ...kf, interpolationOut: kf.interpolationOut ?? "smooth" }))
      .sort((a, b) => a.frame - b.frame)
  };
}
