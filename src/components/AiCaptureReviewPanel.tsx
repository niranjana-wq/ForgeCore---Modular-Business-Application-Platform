import React, { useRef, useState } from 'react';
import {
  CheckCircle2,
  FileText,
  Mic,
  MicOff,
  Sparkles,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type { AiReviewItem, AiSourceType } from '../packages/forgecore-api-client/index.ts';
import type { VariationDescriptor } from '../apps/variations/registry.ts';
import {
  Button,
  EmptyState,
  Input,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';

interface AiCaptureReviewPanelProps {
  catalog: VariationDescriptor[];
  reviews: AiReviewItem[];
  migrationRequired?: boolean;
  onClose: () => void;
  onExtractCapture: (payload: {
    sourceType: AiSourceType;
    targetModuleKey: string;
    filename?: string;
    mimeType?: string;
    contentBase64?: string;
    textInput?: string;
  }) => Promise<boolean>;
  onApproveReview: (
    reviewId: number,
    payload?: { title?: string; status?: string },
  ) => Promise<void>;
  onRejectReview: (reviewId: number, reviewNote?: string) => Promise<void>;
}

function readFileAsBase64(file: File): Promise<{ base64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
      resolve({ base64, mimeType: file.type || 'application/octet-stream' });
    };
    reader.onerror = () => reject(reader.error ?? new Error('Unable to read selected file.'));
    reader.readAsDataURL(file);
  });
}

export const AiCaptureReviewPanel: React.FC<AiCaptureReviewPanelProps> = ({
  catalog,
  reviews,
  migrationRequired = false,
  onClose,
  onExtractCapture,
  onApproveReview,
  onRejectReview,
}) => {
  const [captureMode, setCaptureMode] = useState<AiSourceType>('ocr_image');
  const [targetModuleKey, setTargetModuleKey] = useState<string>(
    catalog[0]?.moduleKey ?? 'core.records',
  );
  const [textInput, setTextInput] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [extracting, setExtracting] = useState(false);

  const [reviewTitleEdits, setReviewTitleEdits] = useState<Record<number, string>>({});
  const [reviewStatusEdits, setReviewStatusEdits] = useState<Record<number, string>>({});
  const [busyReviewId, setBusyReviewId] = useState<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaChunksRef = useRef<BlobPart[]>([]);

  const startVoiceRecording = async () => {
    setVoiceError(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setVoiceError('Live microphone capture is unavailable in this browser. Upload an audio file instead.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      mediaChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) mediaChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(mediaChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        setRecordedBlob(blob);
        for (const track of stream.getTracks()) track.stop();
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch (err) {
      setVoiceError(err instanceof Error ? err.message : 'Microphone permission denied.');
    }
  };

  const stopVoiceRecording = () => {
    mediaRecorderRef.current?.stop();
    setRecording(false);
  };

  const handleExtract = async (e: React.FormEvent) => {
    e.preventDefault();
    setExtracting(true);
    setVoiceError(null);
    try {
      if (captureMode === 'text_note') {
        if (!textInput.trim()) return;
        const ok = await onExtractCapture({
          sourceType: 'text_note',
          targetModuleKey,
          textInput: textInput.trim(),
        });
        if (ok) setTextInput('');
        return;
      }

      if (captureMode === 'voice_audio' && recordedBlob) {
        const file = new File([recordedBlob], 'voice-capture.webm', {
          type: recordedBlob.type || 'audio/webm',
        });
        const { base64, mimeType } = await readFileAsBase64(file);
        const ok = await onExtractCapture({
          sourceType: 'voice_audio',
          targetModuleKey,
          filename: file.name,
          mimeType,
          contentBase64: base64,
        });
        if (ok) setRecordedBlob(null);
        return;
      }

      if (!selectedFile) return;
      const { base64, mimeType } = await readFileAsBase64(selectedFile);
      const inferredMode: AiSourceType =
        captureMode === 'ocr_image' && mimeType === 'application/pdf'
          ? 'ocr_document'
          : captureMode;
      const ok = await onExtractCapture({
        sourceType: inferredMode,
        targetModuleKey,
        filename: selectedFile.name,
        mimeType,
        contentBase64: base64,
      });
      if (ok) setSelectedFile(null);
    } finally {
      setExtracting(false);
    }
  };

  const pendingReviews = reviews.filter((r) => r.status === 'pending_review');

  return (
    <Surface className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--fc-primary)]" />
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Multimodal AI Capture &amp; Human Review Queue
            </h2>
            <p className="text-xs text-[var(--fc-muted)]">
              Capture photos, PDFs, voice memos, or field notes. Structured records enter the review queue before saving.
            </p>
          </div>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>
          <X className="h-4 w-4" />
          Close
        </Button>
      </div>

      {migrationRequired && (
        <div className="rounded-lg border border-dashed border-[var(--fc-border)] px-4 py-3 text-xs text-[var(--fc-muted)]">
          Run{' '}
          <span className="font-mono text-[var(--fc-text)]">
            supabase/migrations/014_m3_ai_extraction_and_review.sql
          </span>{' '}
          in your Supabase SQL Editor to enable AI capture extraction and the human review queue.
        </div>
      )}

      {/* Capture Form */}
      <form
        onSubmit={handleExtract}
        className="space-y-4 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-4"
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--fc-muted)]">Capture Input Type</span>
            <Select
              className="w-full"
              value={captureMode}
              onChange={(e) => {
                setCaptureMode(e.target.value as AiSourceType);
                setSelectedFile(null);
                setRecordedBlob(null);
              }}
            >
              <option value="ocr_image">Photo / Scan OCR (PNG, JPEG, WebP)</option>
              <option value="ocr_document">PDF Document OCR</option>
              <option value="voice_audio">Voice Capture / Audio Clip</option>
              <option value="text_note">Raw Text / Email Note</option>
            </Select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--fc-muted)]">Target Variation Module</span>
            <Select
              className="w-full"
              value={targetModuleKey}
              onChange={(e) => setTargetModuleKey(e.target.value)}
            >
              {catalog.map((v) => (
                <option key={v.moduleKey} value={v.moduleKey}>
                  {v.appName} ({v.recordNoun})
                </option>
              ))}
            </Select>
          </label>
        </div>

        {captureMode === 'text_note' ? (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--fc-muted)]">Unstructured Field Note</span>
            <textarea
              rows={3}
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder="Paste inspection notes, call summary, or leave request message..."
              className="w-full rounded-lg border border-[var(--fc-border-strong)] bg-[var(--fc-surface)] px-3 py-2 text-sm text-[var(--fc-text)] outline-none focus-visible:border-[var(--fc-primary)]"
              required
            />
          </label>
        ) : captureMode === 'voice_audio' ? (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {!recording ? (
                <Button size="sm" variant="secondary" onClick={startVoiceRecording}>
                  <Mic className="h-3.5 w-3.5" />
                  <span>Record Voice Memo</span>
                </Button>
              ) : (
                <Button size="sm" variant="danger" onClick={stopVoiceRecording}>
                  <MicOff className="h-3.5 w-3.5" />
                  <span>Stop Recording</span>
                </Button>
              )}
              <span className="text-xs text-[var(--fc-muted)]">
                {recordedBlob
                  ? `Recorded audio ready (${Math.round(recordedBlob.size / 1024)} KB)`
                  : 'Or upload an audio clip (.webm, .mp3, .wav)'}
              </span>
            </div>
            <input
              type="file"
              accept="audio/*"
              aria-label="Upload audio clip"
              onChange={(e) => {
                setRecordedBlob(null);
                setSelectedFile(e.target.files?.[0] ?? null);
              }}
              className="block w-full text-xs text-[var(--fc-muted)]"
            />
            {voiceError && <div className="text-xs text-[var(--fc-error)]">{voiceError}</div>}
          </div>
        ) : (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--fc-muted)]">
              {captureMode === 'ocr_document' ? 'Select PDF Document' : 'Select Image or Scan'}
            </span>
            <input
              type="file"
              accept={captureMode === 'ocr_document' ? 'application/pdf' : 'image/*,application/pdf'}
              aria-label="Upload OCR file"
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              className="block w-full text-xs text-[var(--fc-muted)]"
            />
          </label>
        )}

        <div className="flex justify-end">
          <Button
            size="sm"
            variant="accent"
            type="submit"
            disabled={
              extracting ||
              (captureMode === 'text_note'
                ? !textInput.trim()
                : captureMode === 'voice_audio'
                  ? !recordedBlob && !selectedFile
                  : !selectedFile)
            }
          >
            <Upload className="h-3.5 w-3.5" />
            <span>{extracting ? 'Extracting…' : 'Extract to Review Queue'}</span>
          </Button>
        </div>
      </form>

      {/* Human Review Queue */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-[var(--fc-text)]">
            Pending Human Review ({pendingReviews.length})
          </h3>
          <span className="text-xs text-[var(--fc-muted)] tabular-nums">
            Total captures: {reviews.length}
          </span>
        </div>

        {pendingReviews.length === 0 ? (
          <EmptyState
            title="AI review queue is clear"
            description="Run an OCR, voice, or note capture above to stage structured records for human verification."
          />
        ) : (
          <div className="space-y-3">
            {pendingReviews.map((item) => {
              const modDesc =
                catalog.find((c) => c.moduleKey === item.targetModuleKey) ?? catalog[0];
              const draftTitle = reviewTitleEdits[item.id] ?? item.extractedTitle;
              const draftStatus = reviewStatusEdits[item.id] ?? item.extractedStatus;
              return (
                <div
                  key={item.id}
                  className="space-y-3 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <FileText className="h-4 w-4 text-[var(--fc-primary)]" />
                      <span className="text-xs font-semibold text-[var(--fc-text)]">
                        {modDesc.appName}
                      </span>
                      <StatusLabel label={item.sourceType.replace(/_/g, ' ')} tone="neutral" />
                    </div>
                    <span className="font-mono text-xs text-[var(--fc-muted)] tabular-nums">
                      Confidence {Math.round(item.confidence * 100)}% · {item.modelUsed}
                    </span>
                  </div>

                  {item.rawTranscript && (
                    <div className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] p-2.5 text-xs text-[var(--fc-muted)]">
                      {item.rawTranscript}
                    </div>
                  )}

                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="block space-y-1 sm:col-span-2">
                      <span className="text-xs font-medium text-[var(--fc-muted)]">
                        Extracted Title
                      </span>
                      <Input
                        value={draftTitle}
                        onChange={(e) =>
                          setReviewTitleEdits((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-[var(--fc-muted)]">Stage</span>
                      <Select
                        className="w-full"
                        value={draftStatus}
                        onChange={(e) =>
                          setReviewStatusEdits((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                      >
                        {modDesc.statuses.map((s) => (
                          <option key={s} value={s}>
                            {s.replace(/_/g, ' ')}
                          </option>
                        ))}
                      </Select>
                    </label>
                  </div>

                  {Object.keys(item.extractedDataJson ?? {}).length > 0 && (
                    <div className="font-mono text-xs text-[var(--fc-muted)]">
                      Fields:{' '}
                      {Object.entries(item.extractedDataJson)
                        .map(([k, v]) => `${k}=${String(v)}`)
                        .join(' · ')}
                    </div>
                  )}

                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busyReviewId === item.id}
                      onClick={async () => {
                        setBusyReviewId(item.id);
                        try {
                          await onRejectReview(item.id, 'Rejected by human reviewer');
                        } finally {
                          setBusyReviewId(null);
                        }
                      }}
                    >
                      <XCircle className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                      <span>Reject</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busyReviewId === item.id}
                      onClick={async () => {
                        setBusyReviewId(item.id);
                        try {
                          await onApproveReview(item.id, {
                            title: draftTitle,
                            status: draftStatus,
                          });
                        } finally {
                          setBusyReviewId(null);
                        }
                      }}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>Approve &amp; Create Record</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Surface>
  );
};
