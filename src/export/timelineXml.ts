import type { MediaManifest, Timeline } from "../core/types.js";
import { clipEndFrame } from "../core/timeline.js";

export function exportXmeml(timeline: Timeline, manifest: MediaManifest): string {
  const assets = new Map(manifest.entries.map((entry) => [entry.id, entry]));
  const videoTracks = timeline.tracks.filter((track) => track.type !== "audio");
  const audioTracks = timeline.tracks.filter((track) => track.type === "audio");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="5">
  <sequence id="mapleflow-sequence">
    <name>MapleFlow Export</name>
    <duration>${maxFrames(timeline)}</duration>
    <rate><timebase>${timeline.fps}</timebase><ntsc>FALSE</ntsc></rate>
    <media>
      <video>
        <format>
          <samplecharacteristics>
            <width>${timeline.width}</width>
            <height>${timeline.height}</height>
            <rate><timebase>${timeline.fps}</timebase><ntsc>FALSE</ntsc></rate>
          </samplecharacteristics>
        </format>
${videoTracks.map((track, index) => xmemlTrack(track.clips, index, assets, timeline.fps, "video")).join("\n")}
      </video>
      <audio>
${audioTracks.map((track, index) => xmemlTrack(track.clips, index, assets, timeline.fps, "audio")).join("\n")}
      </audio>
    </media>
  </sequence>
</xmeml>
`;
}

export function exportFcpxml(timeline: Timeline, manifest: MediaManifest): string {
  const assets = new Map(manifest.entries.map((entry) => [entry.id, entry]));
  const resourceIds = new Map(manifest.entries.map((entry, index) => [entry.id, `r${index + 2}`]));
  const fpsDuration = `1/${timeline.fps}s`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="r1" name="MapleFlow ${timeline.width}x${timeline.height}" frameDuration="${fpsDuration}" width="${timeline.width}" height="${timeline.height}"/>
${manifest.entries.map((entry) => {
  const id = resourceIds.get(entry.id)!;
  return `    <asset id="${id}" name="${escapeXml(entry.name)}" src="${escapeXml(sourceUri(entry.source))}" duration="${seconds(entry.duration)}s"/>`;
}).join("\n")}
  </resources>
  <library>
    <event name="MapleFlow Export">
      <project name="MapleFlow Export">
        <sequence format="r1" duration="${framesToSeconds(maxFrames(timeline), timeline.fps)}s">
          <spine>
${timeline.tracks.flatMap((track, trackIndex) => track.clips.map((clip) => {
  const asset = assets.get(clip.mediaRef);
  const ref = resourceIds.get(clip.mediaRef);
  const name = asset?.name ?? clip.mediaRef;
  const lane = track.type === "audio" ? -(trackIndex + 1) : trackIndex + 1;
  const offset = framesToSeconds(clip.startFrame, timeline.fps);
  const duration = framesToSeconds(clip.durationFrames, timeline.fps);
  if (clip.mediaType === "text") {
    return `            <title name="${escapeXml(clip.textContent ?? "Text")}" offset="${offset}s" duration="${duration}s" lane="${lane}"/>`;
  }
  return `            <asset-clip name="${escapeXml(name)}" ref="${escapeXml(ref ?? "")}" offset="${offset}s" duration="${duration}s" start="${framesToSeconds(clip.trimStartFrame, timeline.fps)}s" lane="${lane}"/>`;
})).join("\n")}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}

function xmemlTrack(
  clips: Timeline["tracks"][number]["clips"],
  index: number,
  assets: Map<string, MediaManifest["entries"][number]>,
  fps: number,
  kind: "video" | "audio"
): string {
  return `        <track>
${clips.map((clip, clipIndex) => {
  const asset = assets.get(clip.mediaRef);
  const name = clip.mediaType === "text" ? clip.textContent ?? "Text" : asset?.name ?? clip.mediaRef;
  return `          <clipitem id="${kind}-${index + 1}-${clipIndex + 1}">
            <name>${escapeXml(name)}</name>
            <start>${clip.startFrame}</start>
            <end>${clipEndFrame(clip)}</end>
            <in>${clip.trimStartFrame}</in>
            <out>${clip.trimStartFrame + clip.durationFrames}</out>
            <duration>${clip.durationFrames}</duration>
            <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>
          </clipitem>`;
}).join("\n")}
        </track>`;
}

function maxFrames(timeline: Timeline): number {
  return timeline.tracks.reduce((max, track) => Math.max(max, ...track.clips.map(clipEndFrame), 0), 0);
}

function framesToSeconds(frames: number, fps: number): number {
  return Number((frames / fps).toFixed(6));
}

function seconds(value: number): number {
  return Number(value.toFixed(6));
}

function sourceUri(source: MediaManifest["entries"][number]["source"]): string {
  if ("external" in source) return source.external.absolutePath;
  return source.project.relativePath;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}
