import { GoogleGenAI } from '@google/genai';
import { getActiveTraceContext, recordTelemetrySpan } from './telemetry.ts';

export type AiSourceType = 'ocr_image' | 'ocr_document' | 'voice_audio' | 'text_note';

export interface ExtractionModuleSpec {
  moduleKey: string;
  appName: string;
  recordNoun: string;
  statuses: string[];
  fields: { key: string; label: string; type: string; options?: string[] }[];
}

export interface ExtractStructuredRequest {
  sourceType: AiSourceType;
  moduleSpec: ExtractionModuleSpec;
  mimeType?: string;
  contentBase64?: string;
  textInput?: string;
}

export interface ExtractStructuredResult {
  rawTranscript: string;
  extractedTitle: string;
  extractedStatus: string;
  extractedDataJson: Record<string, unknown>;
  confidence: number;
  modelUsed: string;
}

export class AiConfigurationError extends Error {
  readonly code = 'AI_NOT_CONFIGURED';
  constructor(message: string) {
    super(message);
  }
}

let sharedAi: GoogleGenAI | null = null;
let sharedAudioAi: GoogleGenAI | null = null;
let cachedKey = '';

function getAiClients(): { ai: GoogleGenAI; audioAi: GoogleGenAI } {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new AiConfigurationError(
      'GEMINI_API_KEY is not configured on the server. Set GEMINI_API_KEY in server environment secrets to enable OCR and voice AI extraction.',
    );
  }
  if (!sharedAi || !sharedAudioAi || cachedKey !== apiKey) {
    cachedKey = apiKey;
    sharedAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    sharedAudioAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return { ai: sharedAi, audioAi: sharedAudioAi };
}

type TestExtractorFn = (req: ExtractStructuredRequest) => Promise<ExtractStructuredResult>;
let testExtractorOverride: TestExtractorFn | null = null;

export function setAiExtractorForTest(fn: TestExtractorFn | null): void {
  testExtractorOverride = fn;
}

function buildExtractionSchema(spec: ExtractionModuleSpec) {
  const fieldProperties: Record<string, Record<string, unknown>> = {};
  for (const field of spec.fields) {
    if (field.type === 'number') {
      fieldProperties[field.key] = { type: 'number', description: field.label };
    } else {
      fieldProperties[field.key] = {
        type: 'string',
        description: field.options?.length
          ? `${field.label} (options: ${field.options.join(', ')})`
          : field.label,
      };
    }
  }
  if (Object.keys(fieldProperties).length === 0) {
    fieldProperties.summary = { type: 'string', description: 'Concise extracted summary or notes' };
  }

  return {
    type: 'object',
    properties: {
      rawTranscript: {
        type: 'string',
        description: 'Verbatim OCR text or transcript extracted from the input.',
      },
      title: {
        type: 'string',
        description: `Short descriptive ${spec.recordNoun} title (3-10 words).`,
      },
      status: {
        type: 'string',
        description: `Initial workflow status from allowed list: ${spec.statuses.join(', ')}`,
      },
      confidence: {
        type: 'number',
        description: 'Extraction confidence score between 0.0 and 1.0.',
      },
      fields: {
        type: 'object',
        description: 'Extracted domain fields for this record.',
        properties: fieldProperties,
      },
    },
    required: ['rawTranscript', 'title', 'status', 'confidence', 'fields'],
  };
}

function buildExtractionPrompt(spec: ExtractionModuleSpec): string {
  const fieldSummary = spec.fields
    .map((f) => `- ${f.key} (${f.label}, ${f.type}${f.options?.length ? `, options: ${f.options.join('|')}` : ''})`)
    .join('\n');
  return [
    `Extract structured ${spec.appName} (${spec.recordNoun}) data for multi-tenant operational review.`,
    `Allowed statuses: ${spec.statuses.join(', ')}. Default to "${spec.statuses[0] ?? 'open'}" if uncertain.`,
    fieldSummary ? `Target schema fields:\n${fieldSummary}` : 'Extract concise key summary details.',
    'Only populate fields supported by the input. Return valid JSON matching the schema.',
  ].join('\n');
}

function sanitizeExtracted(
  parsed: Record<string, unknown>,
  spec: ExtractionModuleSpec,
  fallbackTranscript: string,
  modelUsed: string,
): ExtractStructuredResult {
  const rawStatus = typeof parsed.status === 'string' ? parsed.status.trim() : '';
  const safeStatus = spec.statuses.includes(rawStatus) ? rawStatus : (spec.statuses[0] ?? 'open');
  const rawTitle = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  const safeTitle = rawTitle.slice(0, 160) || `Captured ${spec.recordNoun}`;
  const rawConfidence = Number(parsed.confidence);
  const safeConfidence = Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(1, rawConfidence))
    : 0.75;
  const rawFields =
    parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)
      ? (parsed.fields as Record<string, unknown>)
      : {};
  const transcript =
    typeof parsed.rawTranscript === 'string' && parsed.rawTranscript.trim()
      ? parsed.rawTranscript.trim()
      : fallbackTranscript;

  return {
    rawTranscript: transcript,
    extractedTitle: safeTitle,
    extractedStatus: safeStatus,
    extractedDataJson: rawFields,
    confidence: safeConfidence,
    modelUsed,
  };
}

export async function extractStructuredRecord(
  req: ExtractStructuredRequest,
): Promise<ExtractStructuredResult> {
  const trace = getActiveTraceContext();
  const startedAt = Date.now();
  let spanStatus: 'ok' | 'error' = 'ok';

  try {
    if (testExtractorOverride) {
      return await testExtractorOverride(req);
    }

    const { ai, audioAi } = getAiClients();
    const schema = buildExtractionSchema(req.moduleSpec);
    const prompt = buildExtractionPrompt(req.moduleSpec);

    if (req.sourceType === 'voice_audio') {
      const mimeType = req.mimeType || 'audio/webm';
      const audioBase64 = req.contentBase64 || '';
      const transcription = await audioAi.interactions.create({
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            mime_type: mimeType,
            data: audioBase64,
          },
          {
            type: 'text',
            text: 'Transcribe this voice recording verbatim.',
          },
        ],
        store: false,
      });

      const transcript = (transcription.output_text || '').trim();
      const structured = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: `${prompt}\n\nVoice Transcript:\n${transcript || '[silence]'}`,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
        store: false,
      });

      const parsed = JSON.parse((structured.output_text || '{}').trim()) as Record<string, unknown>;
      return sanitizeExtracted(
        parsed,
        req.moduleSpec,
        transcript,
        'gemini-3.5-transcribe+gemini-4-hydrogen',
      );
    }

    if (req.sourceType === 'ocr_image') {
      const mimeType = req.mimeType || 'image/png';
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: [
          {
            type: 'image',
            mime_type: mimeType,
            data: req.contentBase64 || '',
          },
          {
            type: 'text',
            text: `Perform OCR on this image and extract structured fields.\n${prompt}`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
        store: false,
      });
      const parsed = JSON.parse((interaction.output_text || '{}').trim()) as Record<string, unknown>;
      return sanitizeExtracted(parsed, req.moduleSpec, '', 'gemini-4-hydrogen');
    }

    if (req.sourceType === 'ocr_document') {
      const mimeType = req.mimeType || 'application/pdf';
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: [
          {
            type: 'document',
            mime_type: mimeType,
            data: req.contentBase64 || '',
          },
          {
            type: 'text',
            text: `Extract text and structured fields from this document.\n${prompt}`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema,
        },
        store: false,
      });
      const parsed = JSON.parse((interaction.output_text || '{}').trim()) as Record<string, unknown>;
      return sanitizeExtracted(parsed, req.moduleSpec, '', 'gemini-4-hydrogen');
    }

    const noteText = (req.textInput || '').trim();
    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      input: `${prompt}\n\nNote Input:\n${noteText}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
      store: false,
    });
    const parsed = JSON.parse((interaction.output_text || '{}').trim()) as Record<string, unknown>;
    return sanitizeExtracted(parsed, req.moduleSpec, noteText, 'gemini-4-hydrogen');
  } catch (err) {
    spanStatus = 'error';
    throw err;
  } finally {
    if (trace) {
      recordTelemetrySpan({
        traceId: trace.traceId,
        name: `ai.extract.${req.sourceType}`,
        kind: 'client',
        status: spanStatus,
        startTimeMs: startedAt,
        durationMs: Math.max(1, Date.now() - startedAt),
        attributes: {
          sourceType: req.sourceType,
          targetModuleKey: req.moduleSpec.moduleKey,
        },
      });
    }
  }
}
