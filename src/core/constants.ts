export const projectConstants = {
  fileExtension: "mapleflow",
  defaultProjectName: "Untitled Project",
  timelineFilename: "project.json",
  manifestFilename: "media.json",
  generationLogFilename: "generation-log.json",
  thumbnailFilename: "thumbnail.jpg",
  mediaDirectoryName: "media",
  recoveryDirectoryName: "recovery",
  chatDirectoryName: "chat-sessions"
} as const;

export const defaults = {
  imageDurationSeconds: 5.0,
  audioTTSDurationSeconds: 10.0,
  textDurationSeconds: 3.0
} as const;
