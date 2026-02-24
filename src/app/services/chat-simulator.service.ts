import { Injectable, signal, inject } from '@angular/core';
import { USER_POOL } from '../data/user-pool';
import { UserMock } from '../models/user.model';

import { TrainingService } from './training.service';
import { NotificationService } from './notification.service';
import { OpenAIService, PreguntaExamen } from './openai-examen.service';
import { KnowledgeBaseService } from './knowledge-base.service';

import { DNI_KNOWLEDGE_BASE } from '../data/mock-dni-knowledge';
import type { DniKnowledgeEntry } from '../data/mock-dni-knowledge';

import { RECIBO_LUZ_KNOWLEDGE_BASE } from '../data/mock-recibo-luz-knowledge';
import type { ReciboLuzKnowledgeEntry, ReciboLuzImageKnowledge } from '../data/mock-recibo-luz-knowledge';

import { GeminiDniService, GeminiHttpError } from './gemini-dni.service';
import { GeminiReciboLuzService } from './gemini-recibo-luz.service';

export type ChatState =
  | 'AWAITING_LEGAL'
  | 'AWAITING_DNI'
  | 'DOCUMENTING'
  | 'TRAINING'
  | 'AWAITING_DOCS'
  | 'IDLE';

export type TrainingStep = 'MENU' | 'READING' | 'EXAM' | 'PUSH_READING';

export interface FileMeta {
  name: string;
  size: number;
  type: string;
  hash: string;
  dataUrl?: string;
}

interface DocumentoValidation {
  ok: boolean;
  error?: string;
  example?: string;
  shouldLog: boolean;
  prefijoNormalizado?: string;
  estructuraNormalizada?: string;
  isExpired?: boolean;
}

export interface Message {
  text: string;
  sender: 'bot' | 'user';
  timestamp: Date;
  type: 'text' | 'file' | 'options';
  options?: string[];
  fileMeta?: FileMeta;
}

@Injectable({ providedIn: 'root' })
export class ChatSimulatorService {
  messages = signal<Message[]>([]);
  currentUser = signal<UserMock | null>(null);
  currentState = signal<ChatState>('AWAITING_LEGAL');

  private currentTrainingStep = signal<TrainingStep>('MENU');
  private docStep = signal<'DNI' | 'RUC' | 'LUZ' | 'FIN'>('DNI');

  private currentModuleIndex = 0;
  private aciertosExamen = 0;

  private trainingService = inject(TrainingService);
  private notifService = inject(NotificationService);
  private openAIService = inject(OpenAIService);
  private kbService = inject(KnowledgeBaseService);

  private geminiDniService = inject(GeminiDniService);
  private geminiReciboLuzService = inject(GeminiReciboLuzService);

  // ✅ Single-flight por archivo
  private dniValidationInFlight = new Map<string, Promise<DocumentoValidation>>();
  private reciboValidationInFlight = new Map<string, Promise<DocumentoValidation>>();

  // ✅ Cache prefixes (SIN duplicados)
  private readonly dniDetectCachePrefix = 'dni_detect_v1_';
  private readonly reciboDetectCachePrefix = 'recibo_luz_detect_v1_';

  // ==========================
  // Cache DNI (solo OK=true)
  // ==========================
  private readDniDetectCache(key: string): DocumentoValidation | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = localStorage.getItem(this.dniDetectCachePrefix + key);
      if (!raw) return null;

      const parsed = JSON.parse(raw) as DocumentoValidation & { at?: number };

      // ✅ si fue fallo, ignóralo
      if (parsed && parsed.ok === false) return null;

      return parsed;
    } catch {
      return null;
    }
  }

  private writeDniDetectCache(key: string, payload: DocumentoValidation) {
    if (typeof window === 'undefined') return;
    try {
      // ✅ NO cachear fallos
      if (!payload?.ok) return;

      const toStore = { ...payload, at: Date.now() };
      localStorage.setItem(this.dniDetectCachePrefix + key, JSON.stringify(toStore));
    } catch {
      // ignore
    }
  }

  // ==========================
  // Cache Recibo (cachea TODO)
  // ==========================
  private readReciboDetectCache(key: string): DocumentoValidation | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = localStorage.getItem(this.reciboDetectCachePrefix + key);
      if (!raw) return null;
      return JSON.parse(raw) as DocumentoValidation;
    } catch {
      return null;
    }
  }

  private writeReciboDetectCache(key: string, value: DocumentoValidation) {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(this.reciboDetectCachePrefix + key, JSON.stringify(value));
    } catch {
      // ignore
    }
  }

  // ==========================
  // Examen / Training
  // ==========================
  private examenActual: PreguntaExamen[] = [];
  private indexActual = 0;

  private isPushFlow = false;
  private module = '';

  // =========================================================
  // Init
  // =========================================================
  initChat() {
    this.currentUser.set(null);
    this.currentState.set('AWAITING_LEGAL');
    this.currentTrainingStep.set('MENU');
    this.docStep.set('DNI');

    this.currentModuleIndex = 0;
    this.aciertosExamen = 0;
    this.examenActual = [];
    this.indexActual = 0;
    this.isPushFlow = false;
    this.module = '';

    this.messages.set([
      {
        text: '¡Hola! Bienvenido al proceso de Onboarding de Retailer Peruano. 🇵🇪',
        sender: 'bot',
        timestamp: new Date(),
        type: 'text',
      },
      {
        text: '¿Aceptas nuestra política de protección de datos (Ley 29733)? (Responde: SI)',
        sender: 'bot',
        timestamp: new Date(),
        type: 'text',
      },
    ]);
  }

  // =========================================================
  // Entrada
  // =========================================================
  processMessage(content: string | FileMeta, type: 'text' | 'file' = 'text') {
    const text = typeof content === 'string' ? content : content.name;

    const traceId =
      (globalThis.crypto as any)?.randomUUID?.() ??
      String(Date.now()) + '_' + Math.random().toString(16).slice(2);

    console.log('[processMessage]', { traceId, type, text });

    const userMsg: Message = {
      text,
      sender: 'user',
      timestamp: new Date(),
      type,
      fileMeta: type === 'file' && typeof content !== 'string' ? content : undefined,
    };

    this.messages.update(prev => [...prev, userMsg]);

    setTimeout(() => {
      console.log('[logicEngine-call]', { traceId, type, text });
      this.logicEngine(content, type, traceId);
    }, 800);
  }

  private logicEngine(input: string | FileMeta, type: 'text' | 'file', traceId: string) {
    if (type === 'file') {
      const file =
        typeof input === 'string'
          ? { name: input, size: 0, type: '', hash: '' }
          : input;

      void this.handleFileProcessing(file, traceId);
      return;
    }

    const text = (input as string).toUpperCase().trim();

    switch (this.currentState()) {
      case 'AWAITING_LEGAL': {
        if (text.includes('SI')) {
          this.currentState.set('AWAITING_DNI');
          this.addBotMsg('¡Gracias! Ahora, ingresa tu número de DNI (8 dígitos).');
        } else {
          this.addBotMsg('❌ No puedes continuar sin aceptar la política. Responde **SI** para continuar.');
        }
        break;
      }

      case 'AWAITING_DNI': {
        const dniInput = (input as string).trim();
        const isValidDni = /^\d{8}$/.test(dniInput);
        if (!isValidDni) {
          this.addBotMsg('❌ DNI inválido. Ingresa un DNI de 8 dígitos.');
          return;
        }

        const found = USER_POOL.find(u => u.dni === dniInput);
        if (!found) {
          this.addBotMsg('❌ DNI no encontrado. Vuelve a intentar.');
          return;
        }

        this.currentUser.set(found);

        let hasPush = false;
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('active_chat_dni', found.dni);
          hasPush = this.checkPendingPush(found.dni);
        }

        if (found.perfil === 'NO_COLABORADOR') {
          this.currentState.set('AWAITING_DOCS');
          this.docStep.set('DNI');
          this.addBotMsg(
            `Hola ${found.nombres}, como Proveedor necesitamos tu documentación. Por favor, adjunta tu **DNI**.`
          );
        } else if (!hasPush) {
          this.currentState.set('TRAINING');
          this.addBotMsg(`Hola ${found.nombres}. He activado tu panel de capacitaciones.`);
          void this.prepararExamenesConIA();
          this.mostrarMenuCapacitaciones();
        }

        this.notifService.push(found.nombres, 'Se identificó en el simulador');
        break;
      }

      case 'AWAITING_DOCS': {
        this.addBotMsg('Por favor, utiliza el clip 📎 para adjuntar el documento solicitado.');
        break;
      }

      case 'TRAINING': {
        this.handleTrainingLogic(input as string);
        break;
      }

      default: {
        if (text.includes('ENTRENAMIENTO')) {
          this.currentState.set('TRAINING');
          this.currentTrainingStep.set('MENU');
          this.startTrainingMenu();
        } else {
          this.addBotMsg('¿Deseas iniciar el "ENTRENAMIENTO"?');
        }
        break;
      }
    }
  }

  // =========================================================
  // Mensajería
  // =========================================================
  private addBotMsg(txt: string) {
    this.messages.update(prev => [
      ...prev,
      { text: txt, sender: 'bot', timestamp: new Date(), type: 'text' },
    ]);
  }

  // =========================================================
  // Training flow
  // =========================================================
  private handleTrainingLogic(input: string) {
    const text = input.toUpperCase().trim();
    const step = this.currentTrainingStep();

    if (step === 'PUSH_READING') {
      if (text === 'SI') {
        this.indexActual = 0;
        this.aciertosExamen = 0;
        this.addBotMsg('🚀 ¡Excelente! Iniciamos la evaluación. Recuerda que se aprueba con **90%**.');
        void this.iniciarCapacitacionConIA(this.currentModuleIndex);
      } else {
        this.addBotMsg("Por favor, confirma con un **'SI'** cuando estés listo.");
      }
      return;
    }

    if (step === 'MENU') {
      const index = parseInt(input, 10) - 1;
      if (Number.isFinite(index) && index >= 0 && index < 3) {
        this.currentModuleIndex = index;
        void this.iniciarCapacitacionConIA(index);
      }
    } else if (step === 'READING') {
      this.lanzarPreguntaIA();
    } else if (step === 'EXAM') {
      void this.procesarRespuestaIA(input);
    }
  }

  private startTrainingMenu() {
    this.messages.update(prev => [
      ...prev,
      {
        text: 'Elige una capacitación:',
        sender: 'bot',
        timestamp: new Date(),
        type: 'options',
        options: ['1. Uso de Caja y POS', '2. Seguridad y Salud (SST)', '3. Prevención de Pérdidas'],
      },
    ]);
  }

  // =========================================================
  // Archivos
  // =========================================================
  private async handleFileProcessing(file: FileMeta, traceId: string) {
    const user = this.currentUser();
    const fileName = (file?.name || '').trim();

    if (!fileName) {
      this.addBotMsg('❌ No pudimos leer el archivo adjunto. Intenta nuevamente.');
      return;
    }

    // Flujo NO_COLABORADOR
    if (user?.perfil === 'NO_COLABORADOR') {
      const step = this.docStep();

      if (step === 'FIN') {
        this.addBotMsg('✅ Tu expediente ya está completo. Si necesitas actualizar un documento, comunícate con RR.HH.');
        return;
      }

      const validation = await this.validateDocumento(file, step, user, traceId);
      if (!validation.ok) {
        if (validation.shouldLog) {
          this.trainingService.registrarEventoDocumento(
            user.dni,
            step,
            fileName,
            'INCORRECTO',
            validation.error,
            validation.prefijoNormalizado,
            validation.estructuraNormalizada,
            file.dataUrl
          );
        }

        this.addBotMsg(`❌ ${validation.error}`);

        if (validation.example) {
          this.addBotMsg(`Sugerencia: **${validation.example}**`);
        }

        if (validation.isExpired) {
          user.dniVencido = true;
          this.currentUser.set({ ...user });
        }

        return;
      }

      const analysisMsg =
        step === 'DNI'
          ? 'Analizando contenido del DNI (estructura, fechas y datos)...'
          : `Analizando documento: ${fileName}...`;

      this.addBotMsg(analysisMsg);

      setTimeout(() => {
        if (step === 'DNI') {
          user.documentos!.dni_adjunto = 'ENVIADO';
          user.dniVencido = false;
          this.currentUser.set({ ...user });
          this.trackDocumentoCargado(user, fileName);
          this.trainingService.registrarEventoDocumento(
            user.dni,
            'DNI',
            fileName,
            'CORRECTO',
            'Archivo recibido',
            undefined,
            undefined,
            file.dataUrl
          );
          this.notifService.push(user.nombres, 'Subió DNI 🪪');
          this.docStep.set('RUC');
          this.addBotMsg('✅ DNI verificado. Ahora, por favor adjunta tu **Ficha RUC**.');
        } else if (step === 'RUC') {
          user.documentos!.ruc_adjunto = 'ENVIADO';
          this.trackDocumentoCargado(user, fileName);
          this.trainingService.registrarEventoDocumento(
            user.dni,
            'RUC',
            fileName,
            'CORRECTO',
            'Archivo recibido',
            undefined,
            undefined,
            file.dataUrl
          );
          this.notifService.push(user.nombres, 'Subió RUC 📄');
          this.docStep.set('LUZ');
          this.addBotMsg('✅ RUC verificado. Finalmente, adjunta tu **Recibo de Luz**.');
        } else if (step === 'LUZ') {
          user.documentos!.recibo_luz = 'ENVIADO';
          this.trackDocumentoCargado(user, fileName);
          this.trainingService.registrarEventoDocumento(
            user.dni,
            'LUZ',
            fileName,
            'CORRECTO',
            'Archivo recibido',
            undefined,
            undefined,
            file.dataUrl
          );
          user.progreso = 'EN REVISION';
          this.notifService.push(user.nombres, 'Completó carga de archivos ✅');
          this.docStep.set('FIN');
          this.currentState.set('IDLE');
          this.addBotMsg('✅ ¡Excelente! Tu expediente está completo y listo para revisión.');
        }
      }, 1500);

      return;
    }

    // Flujo COLABORADOR (simple)
    const lowerName = fileName.toLowerCase();
    this.addBotMsg(`Analizando: ${fileName}...`);
    setTimeout(() => {
      if (lowerName.includes('dni')) this.addBotMsg('✅ DNI verificado.');
      else this.addBotMsg('📄 Archivo recibido.');
    }, 2000);
  }

  private async validateDocumento(
    file: FileMeta,
    step: 'DNI' | 'RUC' | 'LUZ',
    user: UserMock,
    traceId: string
  ): Promise<DocumentoValidation> {
    if (step === 'DNI') return this.validateDniImagen(file, user, traceId);
    if (step === 'LUZ') return await this.validateReciboLuz(file, user, traceId);

    // RUC (solo validación por nombre/ext)
    const fileName = file.name || '';
    const dni = user.dni;
    const lower = fileName.toLowerCase();
    const spec = this.getDocumentoSpec(step, dni);

    if (!this.isAllowedDocExtension(lower)) {
      return {
        ok: false,
        error: 'Formato inválido. El formato del archivo debe ser PNG, JPG o PDF.',
        example: spec.example,
        shouldLog: false,
      };
    }

    const ext = this.getFileExtension(fileName);
    const prefijoNormalizado = this.normalizarPrefijo(fileName, dni, ext);
    const allowedPrefixes = this.getAllowedDocPrefixes(step, dni, spec);

    if (!allowedPrefixes.has(prefijoNormalizado)) {
      return {
        ok: false,
        error: this.getPrefijoErrorMessage(step, dni),
        example: spec.example,
        shouldLog: true,
        prefijoNormalizado,
      };
    }

    if (!lower.includes(dni)) {
      return {
        ok: false,
        error: `Nombre del archivo inválido. Vuelva intentarlo, porfavor DNI: ${dni}.`,
        example: spec.example,
        shouldLog: false,
      };
    }

    return { ok: true, example: spec.example, shouldLog: false };
  }

  private getDocumentoSpec(step: 'DNI' | 'RUC' | 'LUZ', dni: string) {
    if (step === 'DNI') return { prefix: `DNI_${dni}`, ext: '.png', example: `DNI_${dni}.png` };
    if (step === 'RUC') return { prefix: `RUC_${dni}`, ext: '.pdf', example: `RUC_${dni}.pdf` };
    return { prefix: `LUZ_${dni}`, ext: '.pdf', example: `LUZ_${dni}.pdf` };
  }

  private getAllowedDocPrefixes(
    step: 'DNI' | 'RUC' | 'LUZ',
    dni: string,
    spec?: { prefix: string; ext: string }
  ) {
    const target = spec ?? this.getDocumentoSpec(step, dni);
    const basePrefix = this.normalizarPrefijo(`${target.prefix}${target.ext}`, dni, target.ext);
    const learned = this.trainingService.getPrefijosAprendidos(step);
    const allowed = [basePrefix, ...learned].filter(Boolean);
    return new Set(allowed);
  }

  private getPrefijoErrorMessage(step: 'DNI' | 'RUC' | 'LUZ', _dni: string) {
    if (step === 'DNI') return 'Nombre del archivo inválido de DNI. Vuelve a Intentarlo';
    if (step === 'RUC') return 'Nombre del archivo inválido de RUC. Vuelve a Intentarlo';
    return 'Nombre del archivo inválido de LUZ. Vuelve a Intentarlo';
  }

  private trackDocumentoCargado(user: UserMock, fileName: string) {
    user.documentosCargados ??= [];
    if (!user.documentosCargados.includes(fileName)) user.documentosCargados.push(fileName);
  }

  private normalizarPrefijo(fileName: string, dni: string, ext: string) {
    let base = fileName;
    if (ext && base.toLowerCase().endsWith(ext)) base = base.slice(0, -ext.length);

    const dniIndex = base.indexOf(dni);
    if (dniIndex >= 0) base = base.slice(0, dniIndex);

    return base.toLowerCase().replace(/[^a-z]/g, '');
  }

  private getFileExtension(fileName: string): string {
    const lastDot = fileName.lastIndexOf('.');
    if (lastDot < 0) return '';
    return fileName.slice(lastDot).toLowerCase();
  }

  // =========================================================
  // ✅ DNI: dedupe + cache + 429 robusto + traceId
  // =========================================================
  private async validateDniImagen(file: FileMeta, user: UserMock, traceId: string): Promise<DocumentoValidation> {
    const fileName = (file.name || '').trim();
    const lowerName = fileName.toLowerCase();

    // Valida nombre/ext antes de cachear por hash para no aceptar archivos mal nombrados
    if (!this.isAllowedDniExtension(lowerName)) {
      return {
        ok: false,
        error: 'Formato invalido. El DNI debe ser PNG, JPG o JPEG.',
        example: `DNI_${user.dni}.png`,
        shouldLog: true,
      };
    }

    if (!this.isValidDniFileName(fileName, user.dni)) {
      return {
        ok: false,
        error: `Nombre invalido. Debe tener formato DNI_${user.dni}.png (o .jpg/.jpeg).`,
        example: `DNI_${user.dni}.png`,
        shouldLog: true,
      };
    }

    const keyRaw = (file.hash || file.name || '').trim().toLowerCase();
    const key = keyRaw || `nonhash_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    // 1) cache por hash (solo OK)
    const cached = this.readDniDetectCache(key);
    if (cached) {
      console.log('[DNI] cache hit', { traceId, key, ok: cached.ok });
      return cached;
    }

    // 2) single-flight
    const inFlight = this.dniValidationInFlight.get(key);
    if (inFlight) {
      console.warn('[DNI] validation already in-flight, waiting...', { traceId, key });
      return await inFlight;
    }

    const job = this.validateDniImagenInternal(file, user, traceId)
      .then(res => {
        this.writeDniDetectCache(key, res);
        return res;
      })
      .finally(() => this.dniValidationInFlight.delete(key));

    this.dniValidationInFlight.set(key, job);
    return await job;
  }

  private async validateDniImagenInternal(
    file: FileMeta,
    user: UserMock,
    traceId: string
  ): Promise<DocumentoValidation> {
    const fileName = file.name || '';
    const lowerName = fileName.toLowerCase();

    if (!this.isAllowedDniExtension(lowerName)) {
      return {
        ok: false,
        error: 'Formato invalido. El DNI debe ser PNG, JPG o JPEG.',
        example: `DNI_${user.dni}.png`,
        shouldLog: true,
      };
    }

    if (!this.isValidDniFileName(fileName, user.dni)) {
      return {
        ok: false,
        error: `Nombre invalido. Debe tener formato DNI_${user.dni}.png (o .jpg/.jpeg).`,
        example: `DNI_${user.dni}.png`,
        shouldLog: true,
      };
    }

    if (!file.dataUrl) {
      return {
        ok: false,
        error: 'No se pudo leer la imagen para el análisis.',
        example: 'Sube una foto clara del DNI.',
        shouldLog: true,
      };
    }

    const base64Only = file.dataUrl.includes('base64,')
      ? file.dataUrl.split('base64,')[1]
      : file.dataUrl;

    const mimeType =
      file.type && file.type !== 'application/octet-stream'
        ? file.type
        : this.inferMimeType(fileName);

    // (Opcional) Si quieres evitar PDF para DNI porque suele bajar score:
    // if (mimeType === 'application/pdf') {
    //   return {
    //     ok: false,
    //     error: 'Para DNI, adjunta una foto (JPG/PNG). Los PDFs suelen fallar en la validación automática.',
    //     example: 'Foto frontal del DNI, sin recortes.',
    //     shouldLog: true,
    //   };
    // }

    try {
      // 1) Clasificación principal
      const detection = await this.geminiDniService.detectIfDni({
        base64: base64Only,
        mimeType,
        fileName,
        model: 'gemini-3-flash-preview',
        traceId,
      });

      console.log('[DNI.detectIfDni]', {
        traceId,
        fileName,
        mimeType,
        isLikelyDni: detection.isLikelyDni,
        score: detection.score,
        side: detection.side,
      });

      const strongByScore = detection.isLikelyDni && detection.score >= 0.60; // antes 0.65

      if (!strongByScore) {
        // 2) Fallback: senales visuales (1 llamada extra)
        let signalsMatched = false;
        try {
          const signals = await this.geminiDniService.detectDniSignals({
            base64: base64Only,
            mimeType,
            fileName,
            model: 'gemini-3-flash-preview',
            traceId,
          });

          console.log('[DNI.detectDniSignals]', { traceId, fileName, signals });

          const hasDocLabel = signals.hasDniKeyword || signals.hasReniecKeyword;
          const hasPrimaryPattern =
            (signals.hasMrzLike && signals.hasFaceRegion) || signals.hasBarcodeLike;
          const hasIdNumber = signals.hasDniNumber || signals.hasMrzLike;

          signalsMatched = hasDocLabel && hasPrimaryPattern && hasIdNumber;
        } catch (signalsError) {
          console.warn('[DNI.detectDniSignals:error]', {
            traceId,
            fileName,
            error: signalsError instanceof Error ? signalsError.message : String(signalsError),
          });
        }

        if (signalsMatched) {
          return {
            ok: true,
            shouldLog: false,
            estructuraNormalizada: 'dni_signals_match',
          };
        }

        // 3) Fallback: extraccion de numero (2da llamada extra)
        try {
          const ext = await this.geminiDniService.extractDniNumber({
            base64: base64Only,
            mimeType,
            fileName,
            model: 'gemini-3-flash-preview',
            traceId,
          });

          console.log('[DNI.extractDniNumber]', { traceId, fileName, ext });

          if (ext.dni && ext.hasDniLabel) {
            return {
              ok: true,
              shouldLog: false,
              estructuraNormalizada: `dni_extracted:${ext.dni}`,
            };
          }
        } catch (extractError) {
          console.warn('[DNI.extractDniNumber:error]', {
            traceId,
            fileName,
            error: extractError instanceof Error ? extractError.message : String(extractError),
          });
        }

        return {
          ok: false,
          shouldLog: true,
          error: 'Imagen no reconocida como DNI.',
          example: 'Sube una foto frontal del DNI, bien iluminada y sin recortes.',
          estructuraNormalizada: `dni_low_score:${detection.score.toFixed(2)}_side:${detection.side}`,
        };
      }
      // OK por score
      return {
        ok: true,
        shouldLog: false,
        estructuraNormalizada: `dni_score:${detection.score.toFixed(2)}_side:${detection.side}`,
      };
    } catch (error) {
      // ✅ Si es cuota (429), NO intentes fallbacks aquí (evitas 2-3 llamadas)
      const isQuota = this.isGeminiQuotaError(error);
      const friendly = this.formatGeminiError(error);

      console.warn('[DNI.validate:error]', {
        traceId,
        fileName,
        mimeType,
        isQuota,
        error: error instanceof Error ? error.message : String(error),
      });

      const msg = error instanceof Error ? error.message : String(error);
      const isFormat =
        msg.includes('Respuesta JSON invalida') ||
        msg.includes('TRUNCATED_MAX_TOKENS') ||
        msg.includes('DETECT_TRUNCATED_MAX_TOKENS') ||
        msg.includes('DETECT_TRUNCATED_MAX_TOKENS'); // por si viene repetido

      return {
        ok: false,
        error: isFormat ? 'Imagen no reconocida como DNI.' : friendly,
        example: isQuota
          ? 'Espera el tiempo indicado y vuelve a intentar.'
          : 'Sube una foto frontal del DNI, bien iluminada y sin recortes.',
        shouldLog: true,
      };
    }
  }

  // =========================================================
  // ✅ Recibo: dedupe + cache + traceId
  // =========================================================
  private async validateReciboLuz(file: FileMeta, user: UserMock, traceId: string): Promise<DocumentoValidation> {
    const keyRaw = (file.hash || file.name || '').trim().toLowerCase();
    const key = keyRaw || `nonhash_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    // 1) cache
    const cached = this.readReciboDetectCache(key);
    if (cached) {
      console.log('[RECIBO] cache hit', { traceId, key, ok: cached.ok });
      return cached;
    }

    // 2) single-flight
    const inFlight = this.reciboValidationInFlight.get(key);
    if (inFlight) {
      console.warn('[RECIBO] validation already in-flight, waiting...', { traceId, key });
      return await inFlight;
    }

    const job = this.validateReciboLuzInternal(file, user, traceId)
      .then(res => {
        this.writeReciboDetectCache(key, res);
        return res;
      })
      .finally(() => this.reciboValidationInFlight.delete(key));

    this.reciboValidationInFlight.set(key, job);
    return await job;
  }

  private async validateReciboLuzInternal(file: FileMeta, user: UserMock, traceId: string): Promise<DocumentoValidation> {
    const fileName = file.name || '';
    const lowerName = fileName.toLowerCase();

    if (!this.isAllowedDocExtension(lowerName)) {
      return {
        ok: false,
        error: 'Formato inválido. El recibo de luz debe ser PNG, JPG o PDF.',
        example: 'Adjunta el recibo legible (SUMINISTRO, DIRECCION y TOTAL visibles).',
        shouldLog: false,
      };
    }

    // 1) KB match
    const signature = this.normalizarDocumentoFirma(file);
    const match = this.findReciboLuzMatch(file);

    if (match) {
      if (!this.isReciboStructureValid(match.image)) {
        return {
          ok: false,
          error: 'El recibo no cumple la estructura visual mínima.',
          example: 'Recibo completo donde se vea SUMINISTRO, DIRECCION y TOTAL.',
          shouldLog: true,
          estructuraNormalizada: signature,
        };
      }

      const dniEntry = this.findDniEntry(user.dni);
      if (dniEntry) {
        const expected = this.normalizeAddress(dniEntry.domicilio.direccion);
        const actual = this.normalizeAddress(match.domicilio.direccion);

        if (expected && actual && expected !== actual) {
          return {
            ok: false,
            error: 'La dirección del recibo no coincide con el DNI del usuario.',
            example: 'Adjunta un recibo con la misma dirección registrada.',
            shouldLog: true,
          };
        }
      }

      if (match.fechaVencimientoVisible && this.isExpired(match.fechaVencimiento)) {
        return {
          ok: false,
          error: 'Recibo de luz vencido. Adjunta un recibo vigente.',
          shouldLog: true,
          isExpired: true,
        };
      }

      return { ok: true, shouldLog: false };
    }

    // 2) Aprendido
    const learned = this.trainingService.getEstructurasReciboLuz();
    if (signature && learned.includes(signature)) {
      return { ok: true, shouldLog: false };
    }

    // 3) Gemini detect
    if (!file.dataUrl) {
      return {
        ok: false,
        error: 'No se pudo leer el archivo para análisis.',
        example: 'Adjunta una imagen/PDF legible del recibo.',
        shouldLog: true,
        estructuraNormalizada: signature,
      };
    }

    const base64Only = file.dataUrl.includes('base64,') ? file.dataUrl.split('base64,')[1] : file.dataUrl;

    const mimeType =
      file.type && file.type !== 'application/octet-stream'
        ? file.type
        : this.inferMimeType(fileName);

    try {
      const det = await this.geminiReciboLuzService.detectIfReciboLuz({
        base64: base64Only,
        mimeType,
        fileName,
        model: 'gemini-3-flash-preview',
        traceId,
      });

      const ok = det.isLikelyElectricBill && det.score >= 0.65;

      if (!ok) {
        return {
          ok: false,
          shouldLog: true,
          error: `El archivo no parece un recibo de luz. (confianza ${(det.score * 100).toFixed(0)}%).`,
          example: 'Adjunta el recibo completo donde se vea SUMINISTRO, DIRECCION y TOTAL.',
          estructuraNormalizada: `bill_score:${det.score.toFixed(2)}_prov:${det.providerHint}`,
        };
      }

      return {
        ok: true,
        shouldLog: false,
        estructuraNormalizada: `bill_score:${det.score.toFixed(2)}_prov:${det.providerHint}`,
      };
    } catch (e) {
      const isQuota = this.isGeminiQuotaError(e);
      return {
        ok: false,
        shouldLog: true,
        error: this.formatGeminiError(e),
        example: isQuota ? 'Espera el tiempo indicado y vuelve a intentar.' : 'Reintenta o adjunta un archivo más claro.',
        estructuraNormalizada: signature,
      };
    }
  }

  // =========================================================
  // KB / estructura
  // =========================================================
  private findReciboLuzMatch(file: FileMeta): ReciboLuzKnowledgeEntry | undefined {
    const hash = (file.hash || '').toLowerCase();
    const fileName = (file.name || '').toLowerCase();

    for (const entry of RECIBO_LUZ_KNOWLEDGE_BASE) {
      const imageName = this.basename(entry.image.sourceFile).toLowerCase();
      if (hash && entry.image.sourceHashSha256 === hash) return entry;
      if (fileName && imageName === fileName) return entry;
    }
    return undefined;
  }

  private isReciboStructureValid(image: ReciboLuzImageKnowledge): boolean {
    const labels = image.text.map(item => item.label.toUpperCase());
    return (
      image.colorDominant !== 'UNKNOWN' &&
      labels.includes('SUMINISTRO') &&
      labels.includes('DIRECCION') &&
      labels.includes('TOTAL')
    );
  }

  private isAllowedDocExtension(lowerName: string): boolean {
    return (
      lowerName.endsWith('.png') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg') ||
      lowerName.endsWith('.pdf')
    );
  }

  private isAllowedDniExtension(lowerName: string): boolean {
    return (
      lowerName.endsWith('.png') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg')
    );
  }

  private isValidDniFileName(fileName: string, dni: string): boolean {
    const trimmed = (fileName || '').trim();
    const expected = new RegExp(`^DNI_${dni}\\.(png|jpg|jpeg)$`, 'i');
    return expected.test(trimmed);
  }

  private isExpired(dateIso: string): boolean {
    const expiresAt = new Date(`${dateIso}T23:59:59`);
    if (Number.isNaN(expiresAt.getTime())) return false;
    return new Date() > expiresAt;
  }

  private basename(path: string): string {
    const normalized = (path || '').replace(/\\/g, '/');
    const parts = normalized.split('/');
    return parts[parts.length - 1] || '';
  }

  private normalizeText(text: string): string {
    return (text || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private normalizeAddress(text: string): string {
    const normalized = this.normalizeText(text).replace(/[^a-z0-9 ]/g, ' ');
    const tokens = normalized.split(' ').filter(Boolean);
    const cleaned = tokens.map(token => {
      if (!/^\d+$/.test(token)) return token;
      const trimmed = token.replace(/^0+/, '');
      return trimmed.length ? trimmed : '0';
    });
    return cleaned.join(' ');
  }

  private findDniEntry(dni: string): DniKnowledgeEntry | undefined {
    return DNI_KNOWLEDGE_BASE.find(entry => entry.dni === dni);
  }

  private normalizarDocumentoFirma(file: FileMeta): string {
    const hash = (file.hash || '').toLowerCase();
    if (hash) return `hash:${hash}`;
    const name = (file.name || '').toLowerCase();
    return name.replace(/[^a-z0-9]/g, '');
  }

  private inferMimeType(fileName: string): string {
    const ext = this.getFileExtension(fileName);
    if (ext === '.png') return 'image/png';
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.pdf') return 'application/pdf';
    return 'application/octet-stream';
  }

  // =========================================================
  // ✅ Error handling consistente con GeminiHttpError
  // =========================================================
  private isGeminiQuotaError(error: unknown): boolean {
    if (error instanceof GeminiHttpError && error.status === 429) return true;

    const msg = (error instanceof Error && error.message) ? error.message : String(error);
    return (
      msg.includes('RATE_LIMIT_429') ||
      msg.includes('Gemini error 429') ||
      msg.includes('RESOURCE_EXHAUSTED') ||
      msg.includes('Too Many Requests')
    );
  }

  private formatGeminiError(error: unknown): string {
    if (error instanceof GeminiHttpError && error.status === 429) {
      const wait = error.retryAfterMs ? Math.ceil(error.retryAfterMs / 1000) : 15;
      return `Límite de cuota alcanzado (429). Reintenta en ${wait}s.`;
    }

    const msg = (error instanceof Error && error.message) ? error.message : String(error);

    if (msg.includes('ERR_SOCKET_NOT_CONNECTED') || msg.includes('Failed to fetch')) {
      return 'No hay conexión a internet (o el navegador bloqueó la conexión). Revisa tu red/VPN y reintenta.';
    }

    if (msg.includes('TRUNCATED_MAX_TOKENS') || msg.includes('DETECT_TRUNCATED_MAX_TOKENS')) {
      return 'Gemini devolvió una respuesta truncada. Reintenta en unos segundos.';
    }

    if (msg.includes('Respuesta JSON invalida')) {
      return 'Gemini respondió con un formato inválido. Intenta nuevamente en unos segundos.';
    }

    if (msg.includes('Falta apiKey')) {
      return 'No se encontró la API key de Gemini. Revisa tu .env o el localStorage.';
    }

    if (msg.includes('Gemini error')) {
      return msg.length > 600 ? msg.slice(0, 600) + '…' : msg;
    }

    return `No se pudo validar con Gemini: ${msg}`;
  }

  // =========================================================
  // Entrenamiento
  // =========================================================
  async iniciarCapacitacionConIA(idModulo: number) {
    const manual = this.trainingService.getManual(idModulo);
    this.addBotMsg('🤖 Conectando con IA para procesar el material...');
    this.module = manual.titulo;

    try {
      this.examenActual = await this.openAIService.generarExamenReal(manual.titulo, manual.paginas);
      this.indexActual = 0;
      this.presentarPregunta();
    } catch {
      this.addBotMsg('❌ Error al conectar con el motor de IA.');
    }
  }

  private presentarPregunta() {
    const manual = this.trainingService.getManual(this.currentModuleIndex);
    const textoPagina = manual.paginas[this.indexActual];

    this.addBotMsg(`📖 **PÁGINA ${this.indexActual + 1} DE 10**`);
    this.addBotMsg(`_${textoPagina}_`);

    this.currentTrainingStep.set('READING');

    setTimeout(() => {
      this.addBotMsg("Confirma con un **'ok'** o cualquier mensaje cuando termines de leer para iniciar la trivia de esta página. 👇");
    }, 800);
  }

  private lanzarPreguntaIA() {
    const item = this.examenActual[this.indexActual];
    if (!item) {
      this.addBotMsg('No hay pregunta disponible. Regresando al menú.');
      this.currentTrainingStep.set('MENU');
      this.mostrarMenuCapacitaciones();
      return;
    }

    this.addBotMsg(`❓ **EVALUACIÓN PÁG. ${this.indexActual + 1}:**`);
    this.addBotMsg(`${item.pregunta}`);
    this.addBotMsg('_Responde escribiendo detalladamente lo que comprendiste..._');

    this.currentTrainingStep.set('EXAM');
  }

  async procesarRespuestaIA(inputUsuario: string) {
    const user = this.currentUser();
    const item = this.examenActual[this.indexActual];
    if (!user || !item) return;

    const respuestaUser = inputUsuario
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();

    const palabrasClave = (item.keywords || []).map(k =>
      k.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    );

    const aciertosKeywords = palabrasClave.filter(word => respuestaUser.includes(word));

    const learnedCorrect = this.kbService.isLearnedCorrect(item.id, inputUsuario);
    const esCorrecto = learnedCorrect ? true : aciertosKeywords.length >= 1;

    this.trainingService.registrarEventoCapacitacion(
      user.dni,
      item.pregunta,
      inputUsuario,
      esCorrecto,
      item.feedback,
      this.module,
      item.id
    );

    this.currentUser.set({ ...user });

    if (esCorrecto) {
      this.aciertosExamen++;
      this.addBotMsg(
        learnedCorrect
          ? '✅ **Respuesta correcta (aprendido por entrenamiento del admin).**'
          : '✅ **Respuesta correcta.**'
      );
    } else {
      this.addBotMsg('❌ **Respuesta incorrecta.**');
      this.addBotMsg(`💡 *Feedback:* ${item.feedback}`);
    }

    this.indexActual++;

    setTimeout(() => {
      if (this.indexActual < 10) this.presentarPregunta();
      else this.mostrarResumenFinal();
    }, 1500);
  }

  private mostrarResumenFinal() {
    const porcentaje = (this.aciertosExamen / 10) * 100;
    const aprobado = porcentaje >= 90;

    this.addBotMsg('🏁 **EVALUACIÓN FINALIZADA**');
    this.addBotMsg(`📊 **Nota:** ${porcentaje}% (${this.aciertosExamen}/10).`);

    if (aprobado) {
      this.addBotMsg('✅ **Aprobado.** Tu registro ha sido actualizado en el Dashboard.');
      this.actualizarProgresoUsuario('COMPLETADO');
    } else {
      this.addBotMsg('❌ **Desaprobado.** Se ha notificado a RR.HH. sobre tu resultado.');
      this.actualizarProgresoUsuario('REPROBADO');
    }

    if (this.isPushFlow) {
      this.addBotMsg('Gracias por completar la capacitación asignada. ¡Buen día!');
      this.currentState.set('IDLE');
      this.isPushFlow = false;
    } else {
      this.addBotMsg('Regresando al menú principal...');
      this.indexActual = 0;
      this.aciertosExamen = 0;

      setTimeout(() => {
        this.currentTrainingStep.set('MENU');
        this.mostrarMenuCapacitaciones();
      }, 2000);
    }
  }

  private actualizarProgresoUsuario(estado: 'COMPLETADO' | 'REPROBADO') {
    const user = this.currentUser();
    if (!user) return;

    const userInPool = USER_POOL.find(u => u.dni === user.dni);
    if (userInPool) userInPool.progreso = estado;

    this.notifService.push(user.nombres, `Finalizó con ${estado} (${this.aciertosExamen}/10)`);
  }

  private async prepararExamenesConIA() {
    const modulos = this.trainingService.getModulesList();
    for (const titulo of modulos) {
      try {
        await this.openAIService.generarExamenReal(titulo, []);
      } catch {
        console.warn('Módulo no encontrado en mock-exams:', titulo);
      }
    }
  }

  private mostrarMenuCapacitaciones() {
    const opciones = this.trainingService.getModulesList().map((t: string, i: number) => `${i + 1}. ${t}`);

    this.messages.update(prev => [
      ...prev,
      {
        text: 'Selecciona el módulo que deseas realizar hoy:',
        sender: 'bot',
        timestamp: new Date(),
        type: 'options',
        options: opciones,
      },
    ]);
  }

  private checkPendingPush(dni: string): boolean {
    if (typeof window === 'undefined') return false;

    const pending = localStorage.getItem(`pending_push_${dni}`);
    if (!pending) return false;

    const { moduloId, mensaje } = JSON.parse(pending);
    localStorage.removeItem(`pending_push_${dni}`);

    this.isPushFlow = true;

    this.currentModuleIndex = Number(moduloId ?? 3);

    this.currentState.set('TRAINING');
    this.currentTrainingStep.set('PUSH_READING');

    setTimeout(() => {
      this.addBotMsg('🔔 **NOTIFICACIÓN DE RR.HH.**');
      this.addBotMsg(`_"${mensaje}"_`);

      this.messages.update(prev => [
        ...prev,
        {
          text: '📄 Guia_Capacitacion_Oficial.pdf',
          sender: 'bot',
          timestamp: new Date(),
          type: 'file',
        },
      ]);

      setTimeout(() => {
        this.addBotMsg("¿Estás listo para iniciar la capacitación? (Recuerda leer el documento antes). Responde **'SI'** para empezar.");
      }, 1000);
    }, 1500);

    return true;
  }
}

