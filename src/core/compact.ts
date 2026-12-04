import type { AnimPair, Clip, Crop, KeyframeTrack, Rgba, TextStyle, Timeline, Track } from "./types.js";

export interface TimelineWindow {
  startFrame: number;
  endFrame: number;
}

export function compactTimelinePayload(
  timeline: Timeline,
  window?: TimelineWindow,
  expandCaptionClips = false
): Record<string, unknown> {
  const tracks = timeline.tracks.map((track, index) =>
    compactTrack(track, index, timeline.tracks, window, expandCaptionClips)
  );
  const result: Record<string, unknown> = {
    fps: timeline.fps,
    width: timeline.width,
    height: timeline.height,
    backgroundColor: timeline.backgroundColor,
    settingsConfigured: timeline.settingsConfigured,
    tracks
  };
  const captionGroups = compactTimelineCaptionGroups(timeline, window);
  if (captionGroups.length > 0) result.captionGroups = captionGroups;
  return result;
}

function compactTrack(
  track: Track,
  index: number,
  allTracks: Track[],
  window?: TimelineWindow,
  expandCaptionClips = false
): Record<string, unknown> {
  const label = trackLabel(track.type, index, allTracks);

  const allVisible = window
    ? track.clips.filter((clip) => clip.startFrame < window.endFrame && clipEnd(clip) > window.startFrame)
    : track.clips;

  const regularClips: Clip[] = [];
  const captionClipsByGroup = new Map<string, Clip[]>();
  for (const clip of allVisible) {
    if (clip.captionGroupId) {
      const group = captionClipsByGroup.get(clip.captionGroupId) ?? [];
      group.push(clip);
      captionClipsByGroup.set(clip.captionGroupId, group);
    } else {
      regularClips.push(clip);
    }
  }

  const result: Record<string, unknown> = { id: track.id, type: track.type, label };

  if (track.muted) result.muted = true;
  if (track.hidden) result.hidden = true;
  if (!track.syncLocked) result.syncLocked = false;

  // MCP reads keep caption groups compact, while the interactive editor asks
  // for the actual caption clips because it must draw, select and edit them.
  result.clips = (expandCaptionClips ? allVisible : regularClips).map(compactClip);

  if (captionClipsByGroup.size > 0) {
    result.captionGroups = [...captionClipsByGroup.entries()].map(([groupId, clips]) =>
      buildCaptionGroup(groupId, clips, track.clips)
    );
  }

  const shownCount = allVisible.length;
  if (shownCount < track.clips.length) result.totalClips = track.clips.length;

  return result;
}

function compactClip(clip: Clip): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: clip.id,
    mediaRef: clip.mediaRef,
    startFrame: clip.startFrame,
    durationFrames: clip.durationFrames
  };

  if (clip.mediaType !== "video") result.mediaType = clip.mediaType;
  if (clip.sourceClipType !== clip.mediaType) result.sourceClipType = clip.sourceClipType;
  if (clip.speed !== 1) result.speed = r3(clip.speed);
  if (clip.volume !== 1) result.volume = r3(clip.volume);
  if (clip.opacity !== 1) result.opacity = r3(clip.opacity);

  if (clip.mediaType !== "text") {
    if (clip.trimStartFrame !== 0) result.trimStartFrame = clip.trimStartFrame;
    if (clip.trimEndFrame !== 0) result.trimEndFrame = clip.trimEndFrame;
  }

  if (clip.fadeInFrames !== 0) result.fadeInFrames = clip.fadeInFrames;
  if (clip.fadeOutFrames !== 0) result.fadeOutFrames = clip.fadeOutFrames;
  if (clip.fadeInInterpolation !== "linear") result.fadeInInterpolation = clip.fadeInInterpolation;
  if (clip.fadeOutInterpolation !== "linear") result.fadeOutInterpolation = clip.fadeOutInterpolation;

  if (!isIdentityTransform(clip.transform)) result.transform = compactTransform(clip.transform);
  if (!isIdentityCrop(clip.crop)) result.crop = compactCrop(clip.crop);

  const keyframes: Record<string, unknown[][]> = {};
  if (clip.volumeTrack?.keyframes.length) keyframes.volume = compactNumberTrack(clip.volumeTrack);
  if (clip.opacityTrack?.keyframes.length) keyframes.opacity = compactNumberTrack(clip.opacityTrack);
  if (clip.rotationTrack?.keyframes.length) keyframes.rotation = compactNumberTrack(clip.rotationTrack);
  if (clip.positionTrack?.keyframes.length) keyframes.position = compactPairTrack(clip.positionTrack);
  if (clip.scaleTrack?.keyframes.length) keyframes.scale = compactPairTrack(clip.scaleTrack);
  if (clip.cropTrack?.keyframes.length) keyframes.crop = compactCropTrack(clip.cropTrack);
  if (Object.keys(keyframes).length > 0) result.keyframes = keyframes;

  if (clip.linkGroupId) result.linkGroupId = clip.linkGroupId;
  if (clip.editGroupId) result.editGroupId = clip.editGroupId;
  if (clip.captionGroupId) result.captionGroupId = clip.captionGroupId;
  if (clip.generatedRole) result.generatedRole = clip.generatedRole;
  if (clip.sourceClipId) result.sourceClipId = clip.sourceClipId;
  if (clip.textContent !== undefined) result.textContent = clip.textContent;
  if (clip.textStyle) result.textStyle = compactTextStyle(clip.textStyle);
  if (clip.effects?.length) result.effects = clip.effects;

  return result;
}

function compactNumberTrack(track: KeyframeTrack<number>): unknown[][] {
  return track.keyframes.map((kf) => {
    const row: unknown[] = [kf.frame, r3(kf.value)];
    if (kf.interpolationOut !== "smooth") row.push(kf.interpolationOut);
    return row;
  });
}

function compactPairTrack(track: KeyframeTrack<AnimPair>): unknown[][] {
  return track.keyframes.map((kf) => {
    const row: unknown[] = [kf.frame, r3(kf.value.a), r3(kf.value.b)];
    if (kf.interpolationOut !== "smooth") row.push(kf.interpolationOut);
    return row;
  });
}

function compactCropTrack(track: KeyframeTrack<Crop>): unknown[][] {
  return track.keyframes.map((kf) => {
    const row: unknown[] = [
      kf.frame,
      r3(kf.value.top),
      r3(kf.value.right),
      r3(kf.value.bottom),
      r3(kf.value.left)
    ];
    if (kf.interpolationOut !== "smooth") row.push(kf.interpolationOut);
    return row;
  });
}

function buildCaptionGroup(
  groupId: string,
  windowClips: Clip[],
  allTrackClips: Clip[]
): Record<string, unknown> {
  const allInGroup = allTrackClips.filter((c) => c.captionGroupId === groupId);
  const sorted = [...allInGroup].sort((a, b) => a.startFrame - b.startFrame);
  const allStart = Math.min(...sorted.map((c) => c.startFrame));
  const allEnd = Math.max(...sorted.map((c) => clipEnd(c)));

  const visibleSorted = [...windowClips].sort((a, b) => a.startFrame - b.startFrame);
  const rows: unknown[][] = visibleSorted
    .slice(0, 200)
    .map((clip) => [clip.id, clip.startFrame, clip.durationFrames, clip.textContent ?? ""]);

  const group: Record<string, unknown> = {
    captionGroupId: groupId,
    clipCount: allInGroup.length,
    frameRange: [allStart, allEnd],
    clipFormat: ["clipId", "startFrame", "durationFrames", "text"],
    clips: rows
  };

  if (visibleSorted.length > 200) {
    group.clipsNote = `Showing 200 of ${allInGroup.length} caption clips. Page with startFrame/endFrame.`;
  }

  return group;
}

function compactTimelineCaptionGroups(timeline: Timeline, window?: TimelineWindow): Record<string, unknown>[] {
  const groups = new Map<string, Clip[]>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (!clip.captionGroupId) continue;
      if (window && (clip.startFrame >= window.endFrame || clipEnd(clip) <= window.startFrame)) continue;
      const clips = groups.get(clip.captionGroupId) ?? [];
      clips.push(clip);
      groups.set(clip.captionGroupId, clips);
    }
  }
  return [...groups.entries()].map(([groupId, clips]) => {
    const sorted = [...clips].sort((a, b) => a.startFrame - b.startFrame);
    return {
      groupId,
      captionGroupId: groupId,
      clipCount: clips.length,
      frameRange: [sorted[0].startFrame, clipEnd(sorted.at(-1)!)]
    };
  });
}

function isIdentityTransform(t: Clip["transform"]): boolean {
  return (
    t.centerX === 0.5 &&
    t.centerY === 0.5 &&
    t.width === 1 &&
    t.height === 1 &&
    t.rotation === 0 &&
    !t.flipHorizontal &&
    !t.flipVertical
  );
}

function isIdentityCrop(c: Crop): boolean {
  return c.left === 0 && c.top === 0 && c.right === 0 && c.bottom === 0;
}

function compactTransform(t: Clip["transform"]): Record<string, unknown> {
  const result: Record<string, unknown> = {
    centerX: r3(t.centerX),
    centerY: r3(t.centerY),
    width: r3(t.width),
    height: r3(t.height)
  };
  if (t.rotation !== 0) result.rotation = r3(t.rotation);
  if (t.flipHorizontal) result.flipHorizontal = true;
  if (t.flipVertical) result.flipVertical = true;
  return result;
}

function compactCrop(c: Crop): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (c.left !== 0) result.left = r3(c.left);
  if (c.top !== 0) result.top = r3(c.top);
  if (c.right !== 0) result.right = r3(c.right);
  if (c.bottom !== 0) result.bottom = r3(c.bottom);
  return result;
}

function compactTextStyle(style: TextStyle): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  // "Helvetica-Bold" is the default older projects carry; it is drawn as Arial.
  if (style.fontName !== "Arial" && style.fontName !== "Helvetica-Bold") result.fontName = style.fontName;
  if (style.fontSize !== 96) result.fontSize = r3(style.fontSize);
  if (style.fontScale !== 1) result.fontScale = r3(style.fontScale);

  const { r, g, b, a } = style.color;
  if (r !== 1 || g !== 1 || b !== 1 || a !== 1) result.color = compactRgba(style.color);
  if (style.alignment !== "center") result.alignment = style.alignment;

  const isShadowDefault =
    style.shadow.enabled &&
    style.shadow.offsetX === 0 &&
    style.shadow.offsetY === -2 &&
    style.shadow.blur === 6 &&
    style.shadow.color.r === 0 &&
    style.shadow.color.g === 0 &&
    style.shadow.color.b === 0 &&
    style.shadow.color.a === 0.6;
  if (!isShadowDefault) {
    result.shadow = {
      enabled: style.shadow.enabled,
      color: compactRgba(style.shadow.color),
      offsetX: r3(style.shadow.offsetX),
      offsetY: r3(style.shadow.offsetY),
      blur: r3(style.shadow.blur)
    };
  }

  if (style.background.enabled) {
    const box: Record<string, unknown> = { enabled: true, color: compactRgba(style.background.color) };
    if (style.background.paddingX) box.paddingX = r3(style.background.paddingX);
    if (style.background.paddingY) box.paddingY = r3(style.background.paddingY);
    if (style.background.radius) box.radius = r3(style.background.radius);
    result.background = box;
  }
  if (style.border.enabled) result.border = { enabled: true, color: compactRgba(style.border.color) };

  return result;
}

function compactRgba(c: Rgba): Record<string, number> {
  const result: Record<string, number> = { r: r3(c.r), g: r3(c.g), b: r3(c.b) };
  if (c.a !== 1) result.a = r3(c.a);
  return result;
}

function clipEnd(clip: Clip): number {
  return clip.startFrame + clip.durationFrames;
}

function trackLabel(type: string, index: number, tracks: Track[]): string {
  const sameTypeBefore = tracks.slice(0, index + 1).filter((t) => t.type === type).length;
  switch (type) {
    case "audio": return `A${sameTypeBefore}`;
    case "image": return `I${sameTypeBefore}`;
    case "text": return `T${sameTypeBefore}`;
    case "lottie": return `L${sameTypeBefore}`;
    default: return `V${sameTypeBefore}`;
  }
}

function r3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
