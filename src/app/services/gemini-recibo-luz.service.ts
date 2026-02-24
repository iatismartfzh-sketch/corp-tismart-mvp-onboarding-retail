import { Injectable } from '@angular/core';
import { environment } from '../../environments/environment';
import { GeminiHttpError } from './gemini-dni.service';

export interface GeminiBillRequest {
  base64: string;
  mimeType: string; // image/jpeg | image/png | application/pdf
  fileName?: string;
  apiKey?: string;
  model?: string;
  traceId?: string; // ✅ nuevo
}

export interface BillDetectionResult {
  isLikelyElectricBill: boolean;
  score: number; // 0..1
  providerHint:
    | 'HIDRANDINA'
    | 'ENEL'
    | 'LUZ_DEL_SUR'
    | 'ELECTRONORTE'
    | 'ELECTROCENTRO'
    | 'ELECTROSUR'
    | 'SEAL'
    | 'OTHER'
    | 'UNKNOWN';
  reasons?: string[];
  signals?: {
    hasSuministro: boolean;
    hasDireccion: boolean;
    hasTotal: boolean;
    hasPeriodo: boolean;
    hasBarcodeOrQr: boolean;
  };
}

type GeminiErrorMeta = {
  status?: number;
  retryAfterMs?: number;
  raw?: string;
};

@Injectable({ providedIn: 'root' })
export class GeminiReciboLuzService {
  private readonly defaultModel = 'gemini-3-flash-preview';
  private readonly apiRoot = 'https://generativelanguage.googleapis.com/v1beta/models';

  // Free tier: 5 RPM => ~12s, usamos 15s por seguridad
  private readonly minSpacingMs = 15_000;

  // ✅ cola tipada
  private queue: Promise<void> = Promise.resolve();
  private lastCallAt = 0;

  // ✅ cache + dedupe
  private detectCache = new Map<string, { at: number; value: BillDetectionResult }>();
  private readonly detectCacheTtlMs = 10 * 60_000;
  private detectInFlight = new Map<string, Promise<BillDetectionResult>>();

  private readonly cachePositiveThreshold = 0.65;

  async detectIfReciboLuz(request: GeminiBillRequest): Promise<BillDetectionResult> {
    const apiKey = request.apiKey || this.getApiKeyFromStorage();
    if (!apiKey) throw new Error('Falta apiKey para Gemini.');

    const model = request.model || this.defaultModel;
    const endpoint = `${this.apiRoot}/${model}:generateContent`;
    const base64 = this.normalizeBase64(request.base64);

    const sha256 = await this.sha256FromBase64(base64);

    // 1) cache TTL
    const cached = this.detectCache.get(sha256);
    if (cached && Date.now() - cached.at < this.detectCacheTtlMs) {
      return cached.value;
    }

    // 2) dedupe in-flight
    const inFlight = this.detectInFlight.get(sha256);
    if (inFlight) return await inFlight;

    const traceId = request.traceId ?? 'no-trace';

    const job = this.runQueued(async () => {
      const payload = this.buildDetectPayload({
        ...request,
        base64,
      });

      console.log('[GeminiReciboLuzService.detectIfReciboLuz:start]', {
        traceId,
        fileName: request.fileName,
        mimeType: request.mimeType,
        model,
      });

      const result = await this.callDetectWithRetry(endpoint, apiKey, payload);

      // ✅ cache solo si es probable
      if (result.isLikelyElectricBill && result.score >= this.cachePositiveThreshold) {
        this.detectCache.set(sha256, { at: Date.now(), value: result });
      }

      console.log('[GeminiReciboLuzService.detectIfReciboLuz:ok]', {
        traceId,
        isLikelyElectricBill: result.isLikelyElectricBill,
        score: result.score,
        providerHint: result.providerHint,
        cached: result.isLikelyElectricBill && result.score >= this.cachePositiveThreshold,
      });

      return result;
    }).finally(() => {
      this.detectInFlight.delete(sha256);
    });

    this.detectInFlight.set(sha256, job);
    return await job;
  }

  // =========================================================
  // ✅ Cola / Rate limiting (sin espera fija al inicio)
  // =========================================================
  private runQueued<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      const now = Date.now();
      const elapsed = now - this.lastCallAt;
      const wait = Math.max(0, this.minSpacingMs - elapsed);
      if (wait) await this.sleep(wait);

      const result = await fn();
      this.lastCallAt = Date.now();
      return result;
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

  // =========================================================
  // Retry + parse robusto (evita truncados)
  // =========================================================
  private async callDetectWithRetry(
    endpoint: string,
    apiKey: string,
    payload: any
  ): Promise<BillDetectionResult> {
    const data1 = await this.callGemini(endpoint, apiKey, payload);
    const parsed1 = this.tryParseBillDetection(data1);
    if (parsed1) return parsed1;

    const finishReason1 = data1?.candidates?.[0]?.finishReason;
    if (finishReason1 !== 'MAX_TOKENS') {
      throw new Error('Respuesta inválida en detectIfReciboLuz.');
    }

    const retryPayload = {
      ...payload,
      generationConfig: {
        ...payload.generationConfig,
        maxOutputTokens: 128,
        temperature: 0,
        responseMimeType: 'application/json',
      },
    };

    const data2 = await this.callGemini(endpoint, apiKey, retryPayload);
    const parsed2 = this.tryParseBillDetection(data2);
    if (parsed2) return parsed2;

    const finishReason2 = data2?.candidates?.[0]?.finishReason;
    if (finishReason2 === 'MAX_TOKENS') {
      return { isLikelyElectricBill: false, score: 0, providerHint: 'UNKNOWN' };
    }

    throw new Error('Respuesta inválida en detectIfReciboLuz.');
  }

  // =========================================================
  // HTTP
  // =========================================================
  private async callGemini(endpoint: string, apiKey: string, payload: any): Promise<any> {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(payload),
    });

    const raw = await res.text();

    if (!res.ok) {
      const meta = this.parseGeminiErrorMeta(res.status, raw);

      if (res.status === 429) {
        const wait = meta.retryAfterMs ?? this.minSpacingMs;
        throw new GeminiHttpError(
          429,
          'RATE_LIMIT_429',
          `RATE_LIMIT_429: Espera ${Math.ceil(wait / 1000)}s y reintenta.`,
          wait,
          raw
        );
      }

      throw new GeminiHttpError(
        res.status,
        'GEMINI_HTTP_ERROR',
        `Gemini error ${res.status}: ${raw.slice(0, 600)}${raw.length > 600 ? '…' : ''}`,
        meta.retryAfterMs,
        raw
      );
    }

    let data: any;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new GeminiHttpError(
        200,
        'NON_JSON',
        `Gemini responded non-JSON. Body: ${raw.slice(0, 400)}`,
        undefined,
        raw
      );
    }

    if (!data?.candidates?.length) {
      const blockReason = data?.promptFeedback?.blockReason;
      throw new GeminiHttpError(
        200,
        'NO_CANDIDATES',
        `Gemini: no candidates. blockReason=${blockReason ?? 'n/a'}`,
        undefined,
        raw
      );
    }

    return data;
  }

  private parseGeminiErrorMeta(status: number, raw: string): GeminiErrorMeta {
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

  // =========================================================
  // Payload / parse
  // =========================================================
  private buildDetectPayload(request: GeminiBillRequest) {
    return {
      contents: [
        {
          role: 'user',
          parts: [
            {
              inline_data: {
                mime_type: request.mimeType,
                data: request.base64,
              },
            },
            {
              text: [
                'Clasifica si el documento/imagen es un RECIBO DE LUZ (servicio eléctrico) en Perú.',
                'Devuelve SOLO JSON válido. Sin markdown. Sin texto extra.',
                'Sé conservador: si no estás seguro baja score.',
                'reasons: máximo 5.',
              ].join('\n'),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 128,
        responseMimeType: 'application/json',
        responseJsonSchema: {
          type: 'object',
          properties: {
            isLikelyElectricBill: { type: 'boolean' },
            score: { type: 'number' },
            providerHint: {
              type: 'string',
              enum: [
                'HIDRANDINA',
                'ENEL',
                'LUZ_DEL_SUR',
                'ELECTRONORTE',
                'ELECTROCENTRO',
                'ELECTROSUR',
                'SEAL',
                'OTHER',
                'UNKNOWN',
              ],
            },
          },
          required: ['isLikelyElectricBill', 'score', 'providerHint'],
          additionalProperties: false,
        },
      },
    };
  }

  private extractTextFromResponse(data: any): string {
    const cand = data?.candidates?.[0];
    const parts = cand?.content?.parts ?? [];
    const joined = parts
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
      .trim();
    if (!joined) throw new Error('Gemini devolvió candidate sin texto.');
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
      throw new Error(`Respuesta JSON invalida (${context}). Inicio: ${cleaned.slice(0, 200)}…`);
    }
  }

  private isValidBillDetection(v: any): v is BillDetectionResult {
    const providers = new Set([
      'HIDRANDINA',
      'ENEL',
      'LUZ_DEL_SUR',
      'ELECTRONORTE',
      'ELECTROCENTRO',
      'ELECTROSUR',
      'SEAL',
      'OTHER',
      'UNKNOWN',
    ]);

    return (
      v &&
      typeof v.isLikelyElectricBill === 'boolean' &&
      typeof v.score === 'number' &&
      Number.isFinite(v.score) &&
      v.score >= 0 &&
      v.score <= 1 &&
      typeof v.providerHint === 'string' &&
      providers.has(v.providerHint)
    );
  }

  private tryParseBillDetection(data: any): BillDetectionResult | null {
    let text = '';
    try {
      text = this.extractTextFromResponse(data);
    } catch {
      return null;
    }

    try {
      const parsed = this.parseJsonSafely(text, 'detectIfReciboLuz');
      if (this.isValidBillDetection(parsed)) return parsed as BillDetectionResult;
    } catch {
      // ignore and attempt loose parse
    }

    const loose = this.parseBillDetectionLoose(text);
    return loose && this.isValidBillDetection(loose) ? loose : null;
  }

  private parseBillDetectionLoose(text: string): BillDetectionResult | null {
    const boolMatch = text.match(/\"(?:isLikelyElectricBill|esRecibo|esLuz)\"\\s*:\\s*(true|false)/i);
    const scoreMatch = text.match(/\"score\"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)/i);
    const providerMatch = text.match(/\"(?:providerHint|proveedor)\"\\s*:\\s*\"?([A-Z_]+)\"?/i);

    if (!boolMatch || !scoreMatch || !providerMatch) return null;

    const isLikelyElectricBill = boolMatch[1].toLowerCase() === 'true';
    const score = Number(scoreMatch[1]);
    const providerHint = providerMatch[1].toUpperCase() as BillDetectionResult['providerHint'];

    return { isLikelyElectricBill, score, providerHint };
  }

  // =========================================================
  // Base64 / apiKey / sha256
  // =========================================================
  private normalizeBase64(base64: string): string {
    const m = base64.match(/^data:.*;base64,(.*)$/);
    return m ? m[1] : base64;
  }

  private getApiKeyFromStorage(): string | undefined {
    const envKey = (environment as any)?.geminiApiKey;
    if (envKey) return envKey;
    if (typeof window === 'undefined') return undefined;
    return localStorage.getItem('GEMINI_API_KEY') || undefined;
  }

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
