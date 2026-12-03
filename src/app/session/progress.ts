/** Polling state of a long-running job (export, transcription, audio cleanup). */
export interface JobProgress {
  active: boolean;
  percent: number;
  stage: string;
  startedAt: number;
}
