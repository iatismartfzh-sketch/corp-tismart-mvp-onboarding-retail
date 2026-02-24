import { Injectable } from '@angular/core';
import { environment } from '../../environments/environment';

export interface GeminiDniRequest {
  base64: string;
  mimeType: string;
  fileName?: string;
  apiKey?: string;
  model?: string;
  traceId?: string;
}

export interface DniDetectionResult {
  isLikelyDni: boolean;
  score: number;
  side: 'FRONT' | 'BACK' | 'UNKNOWN';
}

export interface DniNumberExtraction {
  dni: string;
  hasDniLabel: boolean;
}

export interface DniSignals {
  hasDniKeyword: boolean;
  hasReniecKeyword: boolean;
  hasMrzLike: boolean;
  hasBarcodeLike: boolean;
  hasFaceRegion: boolean;
  hasDniNumber: boolean;
}

export class GeminiHttpError extends Error {
  status: number;
  code?: string;
  retryAfterMs?: number;
  raw?: string;

  constructor(status: number, code: string, message: string, retryAfterMs?: number, raw?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.raw = raw;
  }
}

@Injectable({ providedIn: 'root' })
export class GeminiDniService {
  private readonly defaultModel = 'gemini-3-flash-preview';
  private readonly apiRoot = 'https://generativelanguage.googleapis.com/v1beta/models';

  // Free tier: 5 RPM => 12s minimo, usamos 15s
  private readonly minSpacingMs = 15_000;

  private queue: Promise<void> = Promise.resolve();

  private detectCache = new Map<string, { at: number; value: DniDetectionResult }>();
  private readonly detectCacheTtlMs = 10 * 60_000;
  private detectInFlight = new Map<string, Promise<DniDetectionResult>>();

  async detectIfDni(request: GeminiDniRequest): Promise<DniDetectionResult> {
    const apiKey = request.apiKey || this.getApiKeyFromStorage();
    if (!apiKey) throw new Error('Falta apiKey para Gemini.');

    const base64 = this.normalizeBase64(request.base64);
    const hash = await this.sha256FromBase64(base64);

    // 1) cache TTL
    const cached = this.detectCache.get(hash);
    if (cached && Date.now() - cached.at < this.detectCacheTtlMs) {
      return cached.value;
    }

    // 2) dedupe in-flight
    const inFlight = this.detectInFlight.get(hash);
    if (inFlight) return await inFlight;

    const job = this.runQueued(async () => {
      const model = request.model || this.defaultModel;
      const endpoint = `${this.apiRoot}/${model}:generateContent`;

      const payload = this.buildDetectPayload({
        ...request,
        base64,
        mimeType: request.mimeType,
      });

      const result = await this.callDetectWithRetry(endpoint, apiKey, payload, request.traceId);

      this.detectCache.set(hash, { at: Date.now(), value: result });
      return result;
    }).finally(() => {
      this.detectInFlight.delete(hash);
    });

    this.detectInFlight.set(hash, job);
    return await job;
  }

  async detectDniSignals(request: GeminiDniRequest): Promise<DniSignals> {
    const apiKey = request.apiKey || this.getApiKeyFromStorage();
    if (!apiKey) throw new Error('Falta apiKey para Gemini.');

    const base64 = this.normalizeBase64(request.base64);
    const model = request.model || this.defaultModel;
    const endpoint = `${this.apiRoot}/${model}:generateContent`;

    const payload = this.buildDetectSignalsPayload({
      ...request,
      base64,
      mimeType: request.mimeType,
    });

    const data = await this.callGemini(endpoint, apiKey, payload);
    const text = this.extractTextFromResponse(data);

    const parsedKv = this.parseSignalsFromText(text);
    if (parsedKv) return parsedKv;

    const parsed = this.parseJsonSafely(text, 'detectDniSignals');

    return {
      hasDniKeyword: Boolean(parsed?.hasDniKeyword),
      hasReniecKeyword: Boolean(parsed?.hasReniecKeyword),
      hasMrzLike: Boolean(parsed?.hasMrzLike),
      hasBarcodeLike: Boolean(parsed?.hasBarcodeLike),
      hasFaceRegion: Boolean(parsed?.hasFaceRegion),
      hasDniNumber: Boolean(parsed?.hasDniNumber),
    };
  }

  async extractDniNumber(request: GeminiDniRequest): Promise<DniNumberExtraction> {
    const apiKey = request.apiKey || this.getApiKeyFromStorage();
    if (!apiKey) throw new Error('Falta apiKey para Gemini.');

    const base64 = this.normalizeBase64(request.base64);
    const model = request.model || this.defaultModel;
    const endpoint = `${this.apiRoot}/${model}:generateContent`;

    const payload = this.buildExtractDniNumberPayload({
      ...request,
      base64,
      mimeType: request.mimeType,
    });

    const data = await this.callGemini(endpoint, apiKey, payload);
    const text = this.extractTextFromResponse(data);

    const kv = this.parseDniNumberFromText(text);
    if (kv) return kv;

    const parsed = this.parseJsonSafely(text, 'extractDniNumber');

    const dni = typeof parsed?.dni === 'string' ? parsed.dni.trim() : '';
    const hasDniLabel = Boolean(parsed?.hasDniLabel);

    return {
      dni: /^\d{8}$/.test(dni) ? dni : '',
      hasDniLabel,
    };
  }

  // =========================
  // Queue / Rate limiting
  // =========================
  private runQueued<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      await this.sleep(this.minSpacingMs);
      return await fn();
    });

    this.queue = task.then(
      () => undefined,
      () => undefined
    );

    return task;
  }

  private sleep(ms: number) {
    return new Promise<void>((r) => setTimeout(r, ms));
  }

  // =========================
  // Retry + parse robusto
  // =========================
  private async callDetectWithRetry(
    endpoint: string,
    apiKey: string,
    payload: any,
    traceId?: string
  ): Promise<DniDetectionResult> {
    const unknownResult: DniDetectionResult = {
      isLikelyDni: false,
      score: 0,
      side: 'UNKNOWN',
    };

    const data1 = await this.callGemini(endpoint, apiKey, payload);
    const parsed1 = this.tryParseDetection(data1);
    if (parsed1) return parsed1;

    const finishReason1 = data1?.candidates?.[0]?.finishReason;
    this.logDetectDebug('first', traceId, data1);
    if (finishReason1 !== 'MAX_TOKENS') {
      console.warn('[GeminiDniService.detectIfDni:fallbackUnknown]', {
        traceId: traceId ?? 'no-trace',
        stage: 'first',
        reason: 'UNPARSED_NON_MAX_TOKENS',
        finishReason: finishReason1 ?? 'n/a',
      });
      return unknownResult;
    }

    const retryPayload = {
      ...payload,
      generationConfig: {
        ...payload.generationConfig,
        maxOutputTokens: 96,
        temperature: 0,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };

    const data2 = await this.callGemini(endpoint, apiKey, retryPayload);
    const parsed2 = this.tryParseDetection(data2);
    if (parsed2) return parsed2;

    const finishReason2 = data2?.candidates?.[0]?.finishReason;
    this.logDetectDebug('retry', traceId, data2);
    if (finishReason2 === 'MAX_TOKENS') {
      console.warn('[GeminiDniService.detectIfDni:fallbackUnknown]', {
        traceId: traceId ?? 'no-trace',
        stage: 'retry',
        reason: 'DETECT_TRUNCATED_MAX_TOKENS',
      });
      return unknownResult;
    }

    console.warn('[GeminiDniService.detectIfDni:fallbackUnknown]', {
      traceId: traceId ?? 'no-trace',
      stage: 'retry',
      reason: 'UNPARSED_NON_MAX_TOKENS',
      finishReason: finishReason2 ?? 'n/a',
    });
    return unknownResult;
  }

  private logDetectDebug(stage: 'first' | 'retry', traceId: string | undefined, data: any) {
    try {
      const finishReason = data?.candidates?.[0]?.finishReason ?? 'n/a';
      const parts = data?.candidates?.[0]?.content?.parts ?? [];
      const partsSummary = Array.isArray(parts)
        ? parts.map((p: any) => ({
          keys: p ? Object.keys(p) : [],
          textLen: typeof p?.text === 'string' ? p.text.length : 0,
          hasInlineData: Boolean(p?.inline_data),
        }))
        : [];
      const text = this.extractTextFromResponse(data);
      const head = text.length > 300 ? text.slice(0, 300) + "..." : text;
      const tail = text.length > 300 ? "..." + text.slice(-300) : text;
      console.warn('[GeminiDniService.detectIfDni:unparsed]', {
        traceId: traceId ?? 'no-trace',
        stage,
        finishReason,
        textLen: text.length,
        textHead: head,
        textTail: tail,
        partsSummary,
      });
    } catch (e) {
      console.warn('[GeminiDniService.detectIfDni:unparsed]', {
        traceId: traceId ?? 'no-trace',
        stage,
        finishReason: data?.candidates?.[0]?.finishReason ?? 'n/a',
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // =========================
  // HTTP
  // =========================
  private async callGemini(endpoint: string, apiKey: string, payload: any): Promise<any> {
    const { response, rawText } = await this.doFetchGemini(endpoint, apiKey, payload);

    if (
      !response.ok &&
      response.status === 400 &&
      payload?.generationConfig?.responseSchema
    ) {
      const fallbackPayload = this.toResponseJsonSchemaPayload(payload);
      const fallback = await this.doFetchGemini(endpoint, apiKey, fallbackPayload);

      if (fallback.response.ok) {
        console.warn('[GeminiDniService.callGemini:schemaFallback]', {
          status: response.status,
          mode: 'responseSchema -> responseJsonSchema',
        });
        return this.parseGeminiSuccess(fallback.rawText);
      }
    }

    if (!response.ok) {
      const meta = this.parseGeminiErrorMeta(response.status, rawText);
      const status = meta.status ?? response.status;
      const message = `Gemini error ${status}: ${rawText}`;
      throw new GeminiHttpError(status, 'GEMINI_HTTP_ERROR', message, meta.retryAfterMs, rawText);
    }

    return this.parseGeminiSuccess(rawText);
  }

  private parseGeminiSuccess(rawText: string): any {
    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Gemini responded non-JSON. Body: ${rawText.slice(0, 400)}`);
    }
    if (!data?.candidates?.length) {
      const blockReason = data?.promptFeedback?.blockReason;
      throw new Error(`Gemini: no candidates. blockReason=${blockReason ?? 'n/a'}`);
    }
    return data;
  }

  private async doFetchGemini(
    endpoint: string,
    apiKey: string,
    payload: any
  ): Promise<{ response: Response; rawText: string }> {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
    });
    const rawText = await response.text();
    return { response, rawText };
  }

  private toResponseJsonSchemaPayload(payload: any): any {
    const responseSchema = payload?.generationConfig?.responseSchema;
    if (!responseSchema) return payload;
    const generationConfig = { ...payload.generationConfig };
    generationConfig.responseJsonSchema = responseSchema;
    delete generationConfig.responseSchema;
    return { ...payload, generationConfig };
  }

  private parseGeminiErrorMeta(status: number, raw: string): { status?: number; retryAfterMs?: number; raw?: string } {
    let retryAfterMs: number | undefined;
    try {
      const j = JSON.parse(raw);
      const details = j?.error?.details;
      const retryInfo = Array.isArray(details)
        ? details.find((d: any) => d?.['@type']?.includes('RetryInfo'))
        : undefined;
      const retryDelay = retryInfo?.retryDelay; // "33s"
      if (typeof retryDelay === 'string' && retryDelay.endsWith('s')) {
        const secs = Number(retryDelay.slice(0, -1));
        if (!Number.isNaN(secs)) retryAfterMs = secs * 1000;
      }
    } catch {
      // ignore
    }
    return { status, retryAfterMs, raw };
  }

  // =========================
  // Payload
  // =========================
  private buildDetectPayload(request: GeminiDniRequest) {
    return {
      contents: [
        {
          parts: [
            {
              inline_data: {
                mime_type: request.mimeType,
                data: request.base64,
              },
            },
            {
              text: [
                'Analiza la imagen y decide si corresponde a un DNI peruano.',
                'Responde EXACTAMENTE una sola linea con este formato:',
                'IS_DNI=<YES|NO>;SCORE=<0.00-1.00>;SIDE=<FRONT|BACK|UNKNOWN>',
                'No agregues markdown ni texto adicional.',
              ].join('\n'),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 96,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
  }

  private buildExtractDniNumberPayload(request: GeminiDniRequest) {
    return {
      contents: [
        {
          parts: [
            {
              inline_data: {
                mime_type: request.mimeType,
                data: request.base64,
              },
            },
            {
              text: [
                'Extrae el numero de DNI peruano (8 digitos) si esta visible.',
                'Responde EXACTAMENTE una sola linea:',
                'DNI=<8DIGITS|NONE>;HAS_LABEL=<YES|NO>',
                'HAS_LABEL=YES solo si ves DNI, DOCUMENTO NACIONAL DE IDENTIDAD o RENIEC.',
                'No agregues markdown ni texto adicional.',
              ].join('\n'),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 64,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
  }

  private buildDetectSignalsPayload(request: GeminiDniRequest) {
    return {
      contents: [
        {
          parts: [
            {
              inline_data: {
                mime_type: request.mimeType,
                data: request.base64,
              },
            },
            {
              text: [
                'Evalua solo las senales visuales del documento.',
                'Responde EXACTAMENTE una sola linea con este formato:',
                'DNI=<YES|NO>;RENIEC=<YES|NO>;MRZ=<YES|NO>;BARCODE=<YES|NO>;FACE=<YES|NO>;NUM8=<YES|NO>',
                'No agregues markdown ni texto adicional.',
              ].join('\n'),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 96,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
  }

  // =========================
  // Parsing helpers
  // =========================
  private extractTextFromResponse(data: any): string {
    const cand = data?.candidates?.[0];
    const parts = cand?.content?.parts ?? [];
    const textParts = parts
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .filter((t: string) => t.trim().length > 0);

    const joined = textParts.join('\n').trim();
    if (!joined) throw new Error('Gemini devolvio candidate sin texto.');
    return joined;
  }

  private parseJsonSafely(text: string, context: string): any {
    const cleaned = (text || '')
      .replace(/```json\s*([\s\S]*?)```/gi, '$1')
      .replace(/```\s*([\s\S]*?)```/gi, '$1')
      .trim();

    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1));
      }
      throw new Error(`Respuesta JSON invalida (${context}). Inicio: ${cleaned.slice(0, 200)}`);
    }
  }

  private isValidDetection(value: any): value is DniDetectionResult {
    return (
      value &&
      typeof value.isLikelyDni === 'boolean' &&
      typeof value.score === 'number' &&
      Number.isFinite(value.score) &&
      value.score >= 0 &&
      value.score <= 1 &&
      typeof value.side === 'string' &&
      ['FRONT', 'BACK', 'UNKNOWN'].includes(value.side)
    );
  }

  private tryParseDetection(data: any): DniDetectionResult | null {
    let text = '';
    try {
      text = this.extractTextFromResponse(data);
    } catch {
      return null;
    }

    try {
      const parsed = this.parseJsonSafely(text, 'detectIfDni');
      if (this.isValidDetection(parsed)) return parsed as DniDetectionResult;
    } catch {
      // ignore and attempt loose parse
    }

    const loose = this.parseDetectionLoose(text);
    return loose && this.isValidDetection(loose) ? loose : null;
  }

  private parseDetectionLoose(text: string): DniDetectionResult | null {
    const parsedKv = this.parseDetectionKv(text);
    if (parsedKv) return parsedKv;

    const boolMatch = text.match(/"(?:isLikelyDni|esDni)"\s*:\s*(true|false)/i);
    const scoreMatch = text.match(/"score"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
    const sideMatch = text.match(/"(?:side|lado)"\s*:\s*"?([A-Z]+)"?/i);

    if (boolMatch && scoreMatch && sideMatch) {
      const isLikelyDni = boolMatch[1].toLowerCase() === 'true';
      const score = Number(scoreMatch[1]);
      const side = sideMatch[1].toUpperCase() as DniDetectionResult['side'];

      if (!['FRONT', 'BACK', 'UNKNOWN'].includes(side)) return null;
      if (!Number.isFinite(score)) return null;

      return { isLikelyDni, score, side };
    }

    // Fallback heuristico para respuestas no estructuradas
    const hasDniKeyword = /\bDNI\b|RENIEC|DOCUMENTO\s+NACIONAL\s+DE\s+IDENTIDAD/i.test(text);
    const hasMrz = /<{2,}|\bPER\d{8}\b/i.test(text);
    const has8digits = /\b\d{8}\b/.test(text);
    const hasPerMrzLine = /\bPER\d{8}</i.test(text);

    let score = 0;
    if (hasDniKeyword) score += 0.35;
    if (has8digits) score += 0.35;
    if (hasMrz || hasPerMrzLine) score += 0.35;
    score = Math.min(1, score);

    if (score < 0.6) return null;

    const side =
      /\bFRONT|ANVERSO|FRENTE\b/i.test(text) ? 'FRONT' : /\bBACK|REVERSO|DORSO\b/i.test(text) ? 'BACK' : 'UNKNOWN';

    return { isLikelyDni: true, score, side };
  }

  private parseDetectionKv(text: string): DniDetectionResult | null {
    const map = this.parseKeyValueLine(text);
    const rawIsDni = map['IS_DNI'] ?? map['ISLIKELYDNI'] ?? map['DNI'];
    const rawScore = map['SCORE'];
    const rawSide = (map['SIDE'] ?? 'UNKNOWN').toUpperCase();

    const isDni = this.toBoolFromValue(rawIsDni);
    const score = rawScore ? Number(rawScore.replace(',', '.')) : Number.NaN;
    const side = rawSide as DniDetectionResult['side'];

    if (isDni === undefined || !Number.isFinite(score)) return null;
    if (!['FRONT', 'BACK', 'UNKNOWN'].includes(side)) return null;

    return {
      isLikelyDni: isDni,
      score: Math.max(0, Math.min(1, score)),
      side,
    };
  }

  private parseSignalsFromText(text: string): DniSignals | null {
    const map = this.parseKeyValueLine(text);
    const hasDniKeyword = this.toBoolFromValue(map['DNI']);
    const hasReniecKeyword = this.toBoolFromValue(map['RENIEC']);
    const hasMrzLike = this.toBoolFromValue(map['MRZ']);
    const hasBarcodeLike = this.toBoolFromValue(map['BARCODE']);
    const hasFaceRegion = this.toBoolFromValue(map['FACE']);
    const hasDniNumber = this.toBoolFromValue(map['NUM8']);

    if (
      hasDniKeyword === undefined ||
      hasReniecKeyword === undefined ||
      hasMrzLike === undefined ||
      hasBarcodeLike === undefined ||
      hasFaceRegion === undefined ||
      hasDniNumber === undefined
    ) {
      return null;
    }

    return {
      hasDniKeyword,
      hasReniecKeyword,
      hasMrzLike,
      hasBarcodeLike,
      hasFaceRegion,
      hasDniNumber,
    };
  }

  private parseDniNumberFromText(text: string): DniNumberExtraction | null {
    const map = this.parseKeyValueLine(text);
    const rawDni = map['DNI'] ?? map['NUMBER'] ?? map['NUM8'];
    const rawLabel = map['HAS_LABEL'] ?? map['LABEL'];

    const hasDniLabel = this.toBoolFromValue(rawLabel);
    const dniMatch = (rawDni ?? '').match(/\b\d{8}\b/);
    const dniFromKv = dniMatch ? dniMatch[0] : '';

    if (hasDniLabel !== undefined || rawDni !== undefined) {
      return {
        dni: dniFromKv,
        hasDniLabel: hasDniLabel ?? false,
      };
    }

    // Fallback: extrae primer numero de 8 digitos del texto libre
    const anyDni = text.match(/\b\d{8}\b/);
    if (!anyDni) return null;

    return {
      dni: anyDni[0],
      hasDniLabel: /\bDNI\b|RENIEC|DOCUMENTO\s+NACIONAL\s+DE\s+IDENTIDAD/i.test(text),
    };
  }

  private parseKeyValueLine(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    const normalized = (text || '').replace(/\r/g, ' ');
    const re = /([A-Z_]+)\s*=\s*([^;\n]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(normalized)) !== null) {
      out[m[1].toUpperCase()] = m[2].trim();
    }
    return out;
  }

  private toBoolFromValue(value?: string): boolean | undefined {
    if (!value) return undefined;
    const v = value.trim().toUpperCase();
    if (['YES', 'TRUE', '1', 'SI', 'S'].includes(v)) return true;
    if (['NO', 'FALSE', '0', 'N'].includes(v)) return false;
    return undefined;
  }

  // =========================
  // Base64 / apiKey
  // =========================
  private normalizeBase64(base64: string): string {
    const match = base64.match(/^data:.*;base64,(.*)$/);
    return match ? match[1] : base64;
  }

  private getApiKeyFromStorage(): string | undefined {
    const envKey = (environment as any)?.geminiApiKey;
    if (envKey) return envKey;
    if (typeof window === 'undefined') return undefined;
    return localStorage.getItem('GEMINI_API_KEY') || undefined;
  }

  // =========================
  // SHA-256
  // =========================
  private async sha256FromBase64(base64: string): Promise<string> {
    const bytes = this.base64ToUint8Array(base64);
    const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
    return this.arrayBufferToHex(hashBuffer);
  }

  private base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  private arrayBufferToHex(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  }
}



