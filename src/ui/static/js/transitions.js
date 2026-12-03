import { api, tool } from "./api.js";
import { transformUi } from "./clipGeometry.js";
import { clipMediaType, findClipLocation } from "./clips.js";
import { activateInspectorSection, renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { seekToFrame, setCurrentFrame } from "./playback.js";
import { refresh } from "./refresh.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { trackRangeIsFree } from "./tracks.js";
import { renderTransitionInspector, selectedTransitionDurationFrames } from "./transitionPanel.js";

export async function applyCrossfade(outgoing, incoming, fadeFrames) {
  // A true crossfade: the incoming clip fades in while the renderer holds the
  // outgoing clip under the fade window. A fade-out on the outgoing side would
  // dip the cut to black instead of blending the two clips.
  await tool("set_clip_properties", { clipIds: [outgoing.id], fadeOutFrames: 0 });
  await tool("set_clip_properties", { clipIds: [incoming.id], fadeInFrames: fadeFrames });
}

async function applyCrossfadeAtCut(cut, fadeFrames) {
  await applyCrossfade(cut.outgoing, cut.incoming, fadeFrames);
  state.selectedClip = cut.incoming.id;
  state.selectedClips = new Set([cut.outgoing.id, cut.incoming.id]);
  setCurrentFrame(cut.frame);
}

export async function applyTransitionTemplateAt(type, frame, requestedTrackIndex) {
  const fadeFrames = selectedTransitionDurationFrames();
  const cut = nearestCutAtFrame(frame, requestedTrackIndex);
  if (type === "fade" && !cut) {
    const edge = nearestClipEdgeAtFrame(frame, requestedTrackIndex);
    if (!edge) return log("Drop Fade near the start or end of a clip.");
    await tool("set_clip_properties", {
      clipIds: [edge.clip.id],
      ...(edge.edge === "start" ? { fadeInFrames: fadeFrames } : { fadeOutFrames: fadeFrames })
    });
    state.selectedClip = edge.clip.id;
    state.selectedClips = new Set([edge.clip.id]);
    setCurrentFrame(edge.frame);
    return;
  }
  if (!cut) return log("Drop the transition on a cut between two touching clips.");
  await applyTransitionPreset(type, cut, fadeFrames);
}

function candidateTrackIndexes(requestedTrackIndex) {
  if (Number.isInteger(requestedTrackIndex) && state.timeline?.tracks?.[requestedTrackIndex]) return [requestedTrackIndex];
  return state.timeline?.tracks?.map((_, index) => index) ?? [];
}

function transitionSnapThresholdFrames() {
  return Math.max(Math.round((state.timeline?.fps ?? 30) / 2), Math.round(24 / Math.max(1, state.pxPerFrame)));
}

function nearestCutAtFrame(frame, requestedTrackIndex) {
  const threshold = transitionSnapThresholdFrames();
  let best = null;
  for (const trackIndex of candidateTrackIndexes(requestedTrackIndex)) {
    const clips = [...(state.timeline?.tracks?.[trackIndex]?.clips ?? [])].sort((a, b) => a.startFrame - b.startFrame);
    for (let index = 0; index < clips.length - 1; index++) {
      const outgoing = clips[index];
      const incoming = clips[index + 1];
      const boundary = outgoing.startFrame + outgoing.durationFrames;
      if (boundary !== incoming.startFrame) continue;
      const distance = Math.abs(boundary - frame);
      if (distance > threshold) continue;
      if (!best || distance < best.distance) best = { trackIndex, outgoing, incoming, frame: boundary, distance };
    }
  }
  return best;
}

function nearestClipEdgeAtFrame(frame, requestedTrackIndex) {
  const threshold = transitionSnapThresholdFrames();
  let best = null;
  for (const trackIndex of candidateTrackIndexes(requestedTrackIndex)) {
    for (const clip of state.timeline?.tracks?.[trackIndex]?.clips ?? []) {
      const startDistance = Math.abs(clip.startFrame - frame);
      if (startDistance <= threshold && (!best || startDistance < best.distance)) {
        best = { trackIndex, clip, edge: "start", frame: clip.startFrame, distance: startDistance };
      }
      const endFrame = clip.startFrame + clip.durationFrames;
      const endDistance = Math.abs(endFrame - frame);
      if (endDistance <= threshold && (!best || endDistance < best.distance)) {
        best = { trackIndex, clip, edge: "end", frame: endFrame, distance: endDistance };
      }
    }
  }
  return best;
}

export async function resizeMotionTransitionAtCut(cut, oldFrames, newFrames) {
  const previousDuration = Math.max(1, Number(oldFrames) || 1);
  const ratio = Math.max(1, newFrames) / previousDuration;
  const properties = ["position", "scale", "crop", "rotation", "opacity"];
  for (const property of properties) {
    const incomingRows = cut.incoming.keyframes?.[property];
    if (Array.isArray(incomingRows) && incomingRows.length > 1) {
      const resized = incomingRows.map((row) => {
        const frame = Number(row[0]);
        if (!Number.isFinite(frame) || frame > previousDuration * 1.5) return [...row];
        return [Math.max(0, Math.round(frame * ratio)), ...row.slice(1)];
      });
      await tool("set_keyframes", { clipId: cut.incoming.id, property, keyframes: resized });
    }
    const outgoingRows = cut.outgoing.keyframes?.[property];
    if (Array.isArray(outgoingRows) && outgoingRows.length > 1) {
      const resized = outgoingRows.map((row) => {
        const frame = Number(row[0]);
        const distanceFromEnd = cut.outgoing.durationFrames - frame;
        if (!Number.isFinite(frame) || distanceFromEnd < 0 || distanceFromEnd > previousDuration * 1.5) return [...row];
        return [Math.max(0, Math.round(cut.outgoing.durationFrames - distanceFromEnd * ratio)), ...row.slice(1)];
      });
      await tool("set_keyframes", { clipId: cut.outgoing.id, property, keyframes: resized });
    }
  }
  if ((cut.incoming.fadeInFrames ?? 0) > 0) {
    await tool("set_clip_properties", {
      clipIds: [cut.incoming.id],
      fadeInFrames: Math.max(1, Math.round(cut.incoming.fadeInFrames * ratio))
    });
  }
}

export const transitionPresets = [
  { type: "none", name: "Cut", desc: "Hard cut - removes any transition at this cut" },
  { type: "crossfade", name: "Crossfade", desc: "The two clips blend into each other" },
  { type: "fade", name: "Fade to black", desc: "A black dip overlays the cut, then clears" },
  { type: "slide-left", name: "Slide Left", desc: "Incoming clip slides in from the right" },
  { type: "slide-right", name: "Slide Right", desc: "Incoming clip slides in from the left" },
  { type: "slide-up", name: "Slide Up", desc: "Incoming clip slides in from the bottom" },
  { type: "slide-down", name: "Slide Down", desc: "Incoming clip slides in from the top" },
  { type: "wipe", name: "Wipe", desc: "Incoming clip is revealed left to right" },
  { type: "wipe-down", name: "Wipe Down", desc: "Incoming clip is revealed top to bottom" },
  { type: "zoom", name: "Zoom In", desc: "Incoming clip zooms and fades in" },
  { type: "spin", name: "Spin In", desc: "Incoming clip rotates and scales in" },
  { type: "pip-right", name: "Full to Corner", desc: "Full-screen video shrinks smoothly into a picture-in-picture at the top right" },
  { type: "corner-full", name: "Corner to Full", desc: "Picture-in-picture at the top right expands smoothly to full screen" },
  { type: "push-left", name: "Push Left", desc: "Incoming clip pushes the outgoing one off screen" },
  { type: "push-right", name: "Push Right", desc: "Incoming clip pushes the outgoing one off screen" },
  { type: "zoom-punch", name: "Zoom Punch", desc: "Punch-in on the outgoing, punch-out on the incoming" },
  { type: "flash", name: "Flash", desc: "Quick white flash across the cut" }
];

export function timelineCuts() {
  const cuts = [];
  (state.timeline?.tracks ?? []).forEach((track, trackIndex) => {
    const sorted = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const outgoing = sorted[index];
      const incoming = sorted[index + 1];
      if (outgoing.startFrame + outgoing.durationFrames !== incoming.startFrame) continue;
      const cut = {
        trackIndex,
        trackType: track.type,
        frame: incoming.startFrame,
        outgoing,
        incoming
      };
      cuts.push({ ...cut, ...transitionDetailsAtCut(cut) });
    }
  });
  return cuts;
}

export function cutKey(cut) {
  return `${cut.outgoing.id}>${cut.incoming.id}`;
}

export function transitionPreset(type) {
  return transitionPresets.find((preset) => preset.type === type) ?? transitionPresets[0];
}

export function transitionDetailsAtCut(cut) {
  const overlay = generatedTransitionOverlayAtCut(cut.frame, cut.incoming.id);
  if (overlay) {
    const media = state.media?.entries?.find((item) => item.id === overlay.mediaRef);
    const type = media?.name === "Flash" ? "flash" : "fade";
    return {
      active: true,
      type,
      name: type === "flash" ? "Flash" : "Fade to black",
      shortName: type === "flash" ? "Flash" : "Fade",
      durationFrames: Math.max(1, overlay.durationFrames ?? 1)
    };
  }
  const fadeIn = Math.max(0, Number(cut.incoming.fadeInFrames ?? 0));
  const fadeOut = Math.max(0, Number(cut.outgoing.fadeOutFrames ?? 0));
  const motionDuration = Math.max(transitionMotionDuration(cut.outgoing), transitionMotionDuration(cut.incoming));
  if (motionDuration > 0) {
    return {
      active: true,
      type: "motion",
      name: "Motion transition",
      shortName: "Motion",
      durationFrames: Math.max(1, motionDuration, fadeIn, fadeOut)
    };
  }
  if (fadeIn > 0) {
    return { active: true, type: "crossfade", name: "Crossfade", shortName: "Blend", durationFrames: fadeIn };
  }
  if (fadeOut > 0) {
    return { active: true, type: "fade-out", name: "Fade out", shortName: "Fade", durationFrames: fadeOut };
  }
  return {
    active: false,
    type: "none",
    name: "Cut",
    shortName: "",
    durationFrames: Math.max(1, Math.round((state.timeline?.fps ?? 30) / 2))
  };
}

function transitionMotionDuration(clip) {
  let duration = 0;
  for (const rows of Object.values(clip.keyframes ?? {})) {
    if (!Array.isArray(rows) || rows.length < 2) continue;
    const frames = rows.map((row) => Number(row?.[0])).filter(Number.isFinite);
    if (frames.length > 1) duration = Math.max(duration, Math.max(...frames) - Math.min(...frames));
  }
  return Math.round(duration);
}

function generatedTransitionOverlayAtCut(frame, incomingId) {
  return (state.timeline?.tracks ?? []).flatMap((track) => track.clips ?? []).find((clip) => {
    if (clip.startFrame > frame || clip.startFrame + clip.durationFrames < frame) return false;
    if (clip.sourceClipId && incomingId && clip.sourceClipId !== incomingId) return false;
    if (clip.generatedRole === "transition-overlay") return true;
    const media = state.media?.entries?.find((item) => item.id === clip.mediaRef);
    return media?.type === "image" && ["Flash", "Dip to Black"].includes(media.name);
  }) ?? null;
}

export function findTargetCut() {
  const cuts = timelineCuts().filter((cut) => cut.trackType !== "audio");
  if (!cuts.length) return null;
  const chosen = cuts.find((cut) => cutKey(cut) === state.selectedTransitionCut);
  if (chosen) return chosen;
  const selected = state.selectedClip ? findClipLocation(state.selectedClip) : null;
  if (selected) {
    // Prefer the cut this clip ENTERS from: transitions live on the incoming side.
    const own = cuts.find((cut) => cut.incoming.id === selected.clip.id)
      ?? cuts.find((cut) => cut.outgoing.id === selected.clip.id);
    if (own) return own;
  }
  return cuts.reduce((best, cur) =>
    Math.abs(cur.frame - state.currentFrame) < Math.abs(best.frame - state.currentFrame) ? cur : best);
}

export function selectTransitionCut(cut) {
  const details = transitionDetailsAtCut(cut);
  state.selectedTransitionCut = cutKey(cut);
  state.selectedClip = cut.incoming.id;
  state.selectedClips = new Set([cut.outgoing.id, cut.incoming.id]);
  state.transitionDurationFrames = details.durationFrames;
  if (details.type !== "none" && details.type !== "motion" && details.type !== "fade-out") {
    state.transitionPreviewType = details.type;
  }
  setCurrentFrame(cut.frame);
  renderTimeline();
  renderSelection();
  renderTransitionInspector(cut.incoming);
  activateInspectorSection("inspector-transition");
}

export async function applyTransitionPreset(type, cut, frames = selectedTransitionDurationFrames()) {
  state.selectedTransitionCut = cutKey(cut);
  state.transitionPreviewType = type;
  state.transitionDurationFrames = Math.max(1, Math.round(frames));
  // A transition owns the cut. Clear fades, motion tracks and generated
  // flash/dip overlays first so replacing one preset cannot leave a white or
  // black interstitial clip behind.
  await clearTransitionAtCut(cut, frames);
  if (type === "none") {
    state.selectedClip = cut.incoming.id;
    state.selectedClips = new Set([cut.outgoing.id, cut.incoming.id]);
    return;
  }
  if (type === "crossfade") {
    await applyCrossfadeAtCut(cut, frames);
    return;
  }
  if (type === "fade") {
    await placeDipToBlackClipAtCut(cut, frames);
    return;
  }
  const incoming = cut.incoming;
  const t = transformUi(incoming);
  const left = t.centerX - t.width / 2;
  const top = t.centerY - t.height / 2;
  if (type === "slide-left" || type === "slide-right") {
    const fromX = type === "slide-left" ? left + 1 : left - 1;
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "position",
      keyframes: [[0, fromX, top, "smooth"], [frames, left, top, "smooth"]]
    });
  } else if (type === "slide-up" || type === "slide-down") {
    const fromY = type === "slide-up" ? top + 1 : top - 1;
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "position",
      keyframes: [[0, left, fromY, "smooth"], [frames, left, top, "smooth"]]
    });
  } else if (type === "wipe") {
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "crop",
      keyframes: [[0, 0, 1, 0, 0, "linear"], [frames, 0, 0, 0, 0, "linear"]]
    });
  } else if (type === "wipe-down") {
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "crop",
      keyframes: [[0, 0, 0, 1, 0, "linear"], [frames, 0, 0, 0, 0, "linear"]]
    });
  } else if (type === "zoom") {
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "scale",
      keyframes: [[0, t.width * 1.3, t.height * 1.3, "smooth"], [frames, t.width, t.height, "smooth"]]
    });
    await tool("set_clip_properties", { clipIds: [incoming.id], fadeInFrames: Math.max(1, Math.round(frames / 2)) });
  } else if (type === "spin") {
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "rotation",
      keyframes: [[0, 180, "smooth"], [frames, 0, "smooth"]]
    });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "scale",
      keyframes: [[0, t.width * 1.25, t.height * 1.25, "smooth"], [frames, t.width, t.height, "smooth"]]
    });
    await tool("set_clip_properties", { clipIds: [incoming.id], fadeInFrames: Math.max(1, Math.round(frames / 2)) });
  } else if (type === "pip-right") {
    if (clipMediaType(incoming) !== "video") {
      throw new Error("Full to Corner requires a video clip after the cut.");
    }
    const motionFrames = Math.max(1, Math.min(frames, incoming.durationFrames));
    const targetWidth = t.width < 0.9 ? t.width : 0.28;
    const targetHeight = t.height < 0.9 ? t.height : 0.28;
    const margin = 0.035;
    const target = {
      ...t,
      centerX: 1 - margin - targetWidth / 2,
      centerY: margin + targetHeight / 2,
      width: targetWidth,
      height: targetHeight
    };
    // Keep the base transform equal to the final state so the inspector,
    // Reset and post-animation frames all agree with the rendered motion.
    await tool("set_clip_properties", { clipIds: [incoming.id], transform: target });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "position",
      keyframes: cinematicPairKeyframes(
        motionFrames,
        { a: 0, b: 0 },
        { a: target.centerX - target.width / 2, b: target.centerY - target.height / 2 }
      )
    });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "scale",
      keyframes: cinematicPairKeyframes(
        motionFrames,
        { a: 1, b: 1 },
        { a: target.width, b: target.height }
      )
    });
  } else if (type === "corner-full") {
    if (clipMediaType(incoming) !== "video") {
      throw new Error("Corner to Full requires a video clip after the cut.");
    }
    const motionFrames = Math.max(1, Math.min(frames, incoming.durationFrames));
    const reduced = t.width < 0.9 || t.height < 0.9;
    const sourceWidth = reduced ? t.width : 0.28;
    const sourceHeight = reduced ? t.height : 0.28;
    const margin = 0.035;
    const sourceLeft = reduced ? t.centerX - sourceWidth / 2 : 1 - margin - sourceWidth;
    const sourceTop = reduced ? t.centerY - sourceHeight / 2 : margin;
    const target = {
      ...t,
      centerX: 0.5,
      centerY: 0.5,
      width: 1,
      height: 1
    };
    // The base transform is the state that remains after the animation.
    await tool("set_clip_properties", { clipIds: [incoming.id], transform: target });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "position",
      keyframes: cinematicPairKeyframes(
        motionFrames,
        { a: sourceLeft, b: sourceTop },
        { a: 0, b: 0 }
      )
    });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "scale",
      keyframes: cinematicPairKeyframes(
        motionFrames,
        { a: sourceWidth, b: sourceHeight },
        { a: 1, b: 1 }
      )
    });
  } else if (type === "push-left" || type === "push-right") {
    // Both clips move together, like DaVinci's Push: the outgoing exits on
    // one side while the incoming enters from the other.
    const out = cut.outgoing;
    const to = transformUi(out);
    const outLeft = to.centerX - to.width / 2;
    const outTop = to.centerY - to.height / 2;
    const direction = type === "push-left" ? 1 : -1;
    await tool("set_keyframes", {
      clipId: out.id,
      property: "position",
      keyframes: [
        [Math.max(0, out.durationFrames - frames), outLeft, outTop, "smooth"],
        [out.durationFrames, outLeft - direction, outTop, "smooth"]
      ]
    });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "position",
      keyframes: [[0, left + direction, top, "smooth"], [frames, left, top, "smooth"]]
    });
  } else if (type === "zoom-punch") {
    // Insta360-style punch: the outgoing zooms in hard, the incoming lands
    // from a zoomed state, with a short crossfade to blend the peak.
    const out = cut.outgoing;
    const to = transformUi(out);
    await tool("set_keyframes", {
      clipId: out.id,
      property: "scale",
      keyframes: [
        [Math.max(0, out.durationFrames - frames), to.width, to.height, "smooth"],
        [out.durationFrames, to.width * 1.6, to.height * 1.6, "smooth"]
      ]
    });
    await tool("set_keyframes", {
      clipId: incoming.id,
      property: "scale",
      keyframes: [[0, t.width * 1.6, t.height * 1.6, "smooth"], [frames, t.width, t.height, "smooth"]]
    });
    await applyCrossfade(out, incoming, Math.max(2, Math.round(frames / 2)));
  } else if (type === "flash") {
    await placeFlashClipAtCut(cut, frames);
  }
  state.selectedClip = incoming.id;
  state.selectedClips = new Set([cut.outgoing.id, incoming.id]);
  seekToFrame(Math.max(0, cut.frame - Math.round(frames / 2)));
}

function cinematicPairKeyframes(frames, from, to) {
  const duration = Math.max(1, Math.round(frames));
  const segments = Math.min(duration, 30);
  const rows = [];
  for (let index = 0; index <= segments; index += 1) {
    const frame = Math.round(duration * index / segments);
    const t = index / segments;
    // Quintic smootherstep has zero velocity and acceleration at both ends.
    // Sampling it into linear frame segments keeps preview and FFmpeg export
    // on the same soft, continuous motion curve.
    const eased = t * t * t * (t * (t * 6 - 15) + 10);
    const row = [
      frame,
      from.a + (to.a - from.a) * eased,
      from.b + (to.b - from.b) * eased,
      "linear"
    ];
    if (rows.at(-1)?.[0] === frame) rows[rows.length - 1] = row;
    else rows.push(row);
  }
  return rows;
}

function keyframesAnimateNearClipEnd(rows, durationFrames, windowFrames) {
  if (!Array.isArray(rows) || rows.length < 2) return false;
  const sorted = [...rows].sort((a, b) => Number(a[0]) - Number(b[0]));
  const previous = sorted.at(-2);
  const last = sorted.at(-1);
  if (Number(last[0]) < durationFrames - windowFrames) return false;
  const values = (row) => row
    .slice(1, typeof row.at(-1) === "string" ? -1 : undefined)
    .map(Number);
  const previousValues = values(previous);
  const lastValues = values(last);
  return previousValues.length !== lastValues.length
    || previousValues.some((value, index) => value !== lastValues[index]);
}

export async function clearTransitionAtCut(cut, frames = selectedTransitionDurationFrames()) {
  const overlayIds = generatedTransitionOverlayIdsAtCut(cut.frame);
  if (overlayIds.length) await tool("remove_clips", { clipIds: overlayIds });
  await tool("set_clip_properties", { clipIds: [cut.outgoing.id], fadeOutFrames: 0 });
  await tool("set_clip_properties", { clipIds: [cut.incoming.id], fadeInFrames: 0 });
  for (const property of ["position", "scale", "crop", "rotation"]) {
    await tool("set_keyframes", { clipId: cut.incoming.id, property, keyframes: [] })
      .catch(() => { /* Nothing to clear. */ });
    const rows = cut.outgoing.keyframes?.[property];
    const endWindow = Math.max(Math.round((state.timeline?.fps ?? 30) * 1.5), Math.round(frames * 2));
    if (keyframesAnimateNearClipEnd(rows, cut.outgoing.durationFrames, endWindow)) {
      await tool("set_keyframes", { clipId: cut.outgoing.id, property, keyframes: [] })
        .catch(() => { /* Nothing to clear. */ });
    }
  }
}

function generatedTransitionOverlayIdsAtCut(frame) {
  const generatedRefs = new Set(
    (state.media?.entries ?? [])
      .filter((item) => item.type === "image" && ["Flash", "Dip to Black"].includes(item.name))
      .map((item) => item.id)
  );
  if (!generatedRefs.size) return [];
  return (state.timeline?.tracks ?? []).flatMap((track) =>
    (track.clips ?? [])
      .filter((clip) =>
        generatedRefs.has(clip.mediaRef) &&
        clip.startFrame <= frame &&
        clip.startFrame + clip.durationFrames >= frame
      )
      .map((clip) => clip.id)
  );
}

async function placeFlashClipAtCut(cut, frames) {
  await placeOverlayColorClipAtCut(cut, frames, { name: "Flash", asset: "/assets/white.png" });
}

// "Fade to black" is a real dip: a black overlay clip straddles the cut and
// fades in/out above both clips, so it darkens regardless of the butt-cut
// crossfade semantics underneath.
async function placeDipToBlackClipAtCut(cut, frames) {
  await placeOverlayColorClipAtCut(cut, frames, { name: "Dip to Black", asset: "/assets/black.png" });
}

async function placeOverlayColorClipAtCut(cut, frames, { name, asset }) {
  let media = state.media?.entries.find((item) => item.name === name && item.type === "image");
  if (!media) {
    const response = await fetch(asset);
    if (!response.ok) throw new Error(`${name} asset unavailable.`);
    const bytes = btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer())));
    const imported = await api("/api/tools/import_media", {
      method: "POST",
      body: JSON.stringify({ name, source: { bytes, mimeType: "image/png" } })
    });
    await refresh();
    media = state.media?.entries.find((item) => item.id === imported.mediaRef);
  }
  if (!media) throw new Error(`Unable to prepare the ${name} asset.`);
  const half = Math.max(1, Math.round(frames / 2));
  const startFrame = Math.max(0, cut.frame - half);
  const durationFrames = half * 2;
  // The flash must sit on a foreground track (lower index) above both clips.
  let trackIndex = state.timeline.tracks.findIndex((track, index) =>
    index < cut.trackIndex && track.type !== "audio" && trackRangeIsFree(index, startFrame, durationFrames));
  if (trackIndex < 0) {
    await tool("add_tracks", { entries: [{ type: "video", index: 0 }] });
    trackIndex = 0;
  }
  const result = await tool("add_clips", {
    entries: [{
      mediaRef: media.id,
      trackIndex,
      startFrame,
      durationFrames,
      includeLinkedAudio: false,
      generatedRole: "transition-overlay",
      sourceClipId: cut.incoming.id
    }]
  });
  const ids = result.addedClipIds ?? [];
  if (ids.length) {
    // The bundled solid-color assets are square. Oversize the transform on
    // the canvas' short axis so the flash/dip covers every aspect ratio.
    const ratio = state.timeline.width / state.timeline.height;
    const transform = ratio >= 1
      ? { centerX: 0.5, centerY: 0.5, width: 1, height: ratio, rotation: 0 }
      : { centerX: 0.5, centerY: 0.5, width: 1 / ratio, height: 1, rotation: 0 };
    await tool("set_clip_properties", {
      clipIds: ids,
      fadeInFrames: half,
      fadeOutFrames: half,
      transform
    });
  }
}
