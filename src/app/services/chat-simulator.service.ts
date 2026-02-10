
import { Injectable, signal, inject } from '@angular/core';
import { USER_POOL } from '../data/user-pool';
import { UserMock } from '../models/user.model';
import { TrainingService } from './training.service';
import { NotificationService } from './notification.service';
import { OpenAIService, PreguntaExamen } from './openai-examen.service';
import { KnowledgeBaseService } from './knowledge-base.service';
import { DNI_KNOWLEDGE_BASE } from '../data/mock-dni-knowledge';
import type { DniKnowledgeEntry, DniImageKnowledge } from '../data/mock-dni-knowledge';
import { RECIBO_LUZ_KNOWLEDGE_BASE } from '../data/mock-recibo-luz-knowledge';
import type { ReciboLuzKnowledgeEntry, ReciboLuzImageKnowledge } from '../data/mock-recibo-luz-knowledge';

export type ChatState = 'AWAITING_LEGAL' | 'AWAITING_DNI' | 'DOCUMENTING' | 'TRAINING' | 'AWAITING_DOCS' | 'IDLE';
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

  private examenActual: PreguntaExamen[] = [];
  private indexActual = 0;

  private isPushFlow = false;

  private module: string = '';

  initChat() {
    // Reset state for a fresh chat session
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
      { text: '¡Hola! Bienvenido al proceso de Onboarding de Retailer Peruano. 🇵🇪', sender: 'bot', timestamp: new Date(), type: 'text' },
      { text: '¿Aceptas nuestra política de protección de datos (Ley 29733)? (Responde: SI)', sender: 'bot', timestamp: new Date(), type: 'text' }
    ]);
  }

  processMessage(content: string | FileMeta, type: 'text' | 'file' = 'text') {
    const text = typeof content === 'string' ? content : content.name;
    const userMsg: Message = {
      text,
      sender: 'user',
      timestamp: new Date(),
      type: type,
      fileMeta: type === 'file' && typeof content !== 'string' ? content : undefined
    };
    this.messages.update(prev => [...prev, userMsg]);
    setTimeout(() => this.logicEngine(content, type), 800);
  }

  private logicEngine(input: string | FileMeta, type: 'text' | 'file') {
    if (type === 'file') {
      this.handleFileProcessing(typeof input === 'string' ? { name: input, size: 0, type: '', hash: '' } : input);
      return;
    }

    const text = (input as string).toUpperCase().trim();

    switch (this.currentState()) {
      case 'AWAITING_LEGAL':
        if (text.includes('SI')) {
          this.currentState.set('AWAITING_DNI');
          this.addBotMsg('¡Gracias! Ahora, ingresa tu número de DNI (8 dígitos).');
        } else {
          this.addBotMsg('❌ No puedes continuar sin aceptar la política. Responde **SI** para continuar.');
        }
        break;

      case 'AWAITING_DNI':
        const dniInput = (input as string).trim();
        const isValidDni = /^\d{8}$/.test(dniInput);
        if (!isValidDni) {
          this.addBotMsg('❌ DNI inválido. Ingresa un DNI de 8 dígitos.');
          return;
        }

        const found = USER_POOL.find(u => u.dni === dniInput);
        if (found) {
          this.currentUser.set(found);
          let hasPush = false;
          if (typeof window !== 'undefined') {
            sessionStorage.setItem('active_chat_dni', found.dni);
            hasPush = this.checkPendingPush(found.dni);
          }

          if (found.perfil === 'NO_COLABORADOR') {
            this.currentState.set('AWAITING_DOCS');
            this.docStep.set('DNI');
            this.addBotMsg(`Hola ${found.nombres}, como Proveedor necesitamos tu documentación. Por favor, adjunta tu **DNI**.`);
          } else if (!hasPush) {
            this.currentState.set('TRAINING');
            this.addBotMsg(`Hola ${found.nombres}. He activado tu panel de capacitaciones.`);
            this.prepararExamenesConIA();
            this.mostrarMenuCapacitaciones();
          }

          this.notifService.push(found.nombres, 'Se identificó en el simulador');

        } else {
          this.addBotMsg('❌ DNI no encontrado. Vuelve a intentar.');
        }
        break;

      case 'AWAITING_DOCS':
        this.addBotMsg('Por favor, utiliza el clip 📎 para adjuntar el documento solicitado.');
        break;
      case 'TRAINING':
        this.handleTrainingLogic(input as string);
        break;

      default:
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

  private handleTrainingLogic(input: string) {
    const text = input.toUpperCase().trim();
    const step = this.currentTrainingStep();

    if (step === 'PUSH_READING') {
      if (text === 'SI') {
        this.indexActual = 0;
        this.aciertosExamen = 0;
        this.addBotMsg("🚀 ¡Excelente! Iniciamos la evaluación. Recuerda que se aprueba con **90%**.");
        this.iniciarCapacitacionConIA(this.currentModuleIndex);
      } else {
        this.addBotMsg("Por favor, confirma con un **'SI'** cuando estés listo.");
      }
      return;
    }

    // Mantener tu lógica anterior para MENU, READING y EXAM
    if (step === 'MENU') {
      const index = parseInt(input) - 1;
      if (index >= 0 && index < 3) {
        this.currentModuleIndex = index;
        this.iniciarCapacitacionConIA(index);
      }
    } else if (step === 'READING') {
      this.lanzarPreguntaIA();
    } else if (step === 'EXAM') {
      this.procesarRespuestaIA(input);
    }
  }


  private startTrainingMenu() {
    this.messages.update(prev => [...prev, {
        text: 'Elige una capacitación:',
        sender: 'bot',
        timestamp: new Date(),
        type: 'options',
        options: ['1. Uso de Caja y POS', '2. Seguridad y Salud (SST)', '3. Prevención de Pérdidas']
    }]);
  }

  private addBotMsg(txt: string) {
    this.messages.update(prev => [...prev, { text: txt, sender: 'bot', timestamp: new Date(), type: 'text' }]);
  }


  private handleFileProcessing(file: FileMeta) {
    const user = this.currentUser();
    const fileName = (file?.name || '').trim();
    if (!fileName) {
      this.addBotMsg('❌ No pudimos leer el archivo adjunto. Intenta nuevamente.');
      return;
    }

    // Si no es colaborador, seguimos el flujo de checklist
    if (user?.perfil === 'NO_COLABORADOR') {
      const step = this.docStep();
      if (step === 'FIN') {
        this.addBotMsg('✅ Tu expediente ya está completo. Si necesitas actualizar un documento, comunícate con RR.HH.');
        return;
      }
      const validation = this.validateDocumento(file, step, user);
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

      const analysisMsg = step === 'DNI'
        ? 'Analizando contenido del DNI (estructura, fechas y datos)...'
        : `Analizando documento: ${fileName}...`;
      this.addBotMsg(analysisMsg);

      setTimeout(() => {
        if (step === 'DNI') {
          user.documentos!.dni_adjunto = 'ENVIADO'; // Actualiza el modelo
          user.dniVencido = false;
          this.currentUser.set({ ...user });
          this.trackDocumentoCargado(user, fileName);
          this.trainingService.registrarEventoDocumento(user.dni, 'DNI', fileName, 'CORRECTO', 'Archivo recibido', undefined, undefined, file.dataUrl);
          this.notifService.push(user.nombres, 'Subió DNI 🪪'); // Dispara notificación
          this.docStep.set('RUC');
          this.addBotMsg('✅ DNI verificado. Ahora, por favor adjunta tu **Ficha RUC**.');
        }
        else if (step === 'RUC') {
          user.documentos!.ruc_adjunto = 'ENVIADO';
          this.trackDocumentoCargado(user, fileName);
          this.trainingService.registrarEventoDocumento(user.dni, 'RUC', fileName, 'CORRECTO', 'Archivo recibido', undefined, undefined, file.dataUrl);
          this.notifService.push(user.nombres, 'Subió RUC 📄');
          this.docStep.set('LUZ');
          this.addBotMsg('✅ RUC verificado. Finalmente, adjunta tu **Recibo de Luz**.');
        }
        else if (step === 'LUZ') {
          user.documentos!.recibo_luz = 'ENVIADO';
          this.trackDocumentoCargado(user, fileName);
          this.trainingService.registrarEventoDocumento(user.dni, 'LUZ', fileName, 'CORRECTO', 'Archivo recibido', undefined, undefined, file.dataUrl);
          user.progreso = 'EN REVISION'; // Finaliza el estado general
          this.notifService.push(user.nombres, 'Completó carga de archivos ✅');
          this.docStep.set('FIN');
          this.currentState.set('IDLE');
          this.addBotMsg('✅ ¡Excelente! Tu expediente está completo y listo para revisión.');
        }
      }, 1500);
    } else {
      // Comportamiento original para Colaboradores
      const lowerName = fileName.toLowerCase();
      this.addBotMsg(`Analizando: ${fileName}...`);
      setTimeout(() => {
        if (lowerName.includes('dni')) this.addBotMsg('✅ DNI verificado.');
        else this.addBotMsg('📄 Archivo recibido.');
      }, 2000);
    }
  }

  private validateDocumento(file: FileMeta, step: 'DNI' | 'RUC' | 'LUZ', user: UserMock): DocumentoValidation {
    if (step === 'DNI') {
      return this.validateDniImagen(file, user);
    }
    if (step === 'LUZ') {
      return this.validateReciboLuz(file, user);
    }

    const fileName = file.name || '';
    const dni = user.dni;
    const lower = fileName.toLowerCase();
    const spec = this.getDocumentoSpec(step, dni);

    if (!this.isAllowedDocExtension(lower)) {
      return {
        ok: false,
        error: 'Formato inválido. El formato del archivo debe ser PNG, JPG o PDF.',
        example: spec.example,
        shouldLog: false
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
        prefijoNormalizado
      };
    }

    if (!lower.includes(dni)) {
      return {
        ok: false,
        error: `Nombre del archivo inválido. Vuelva intentarlo, porfavor DNI: ${dni}.`,
        example: spec.example,
        shouldLog: false
      };
    }

    return { ok: true, example: spec.example, shouldLog: false };
  }

  private getDocumentoSpec(step: 'DNI' | 'RUC' | 'LUZ', dni: string) {
    if (step === 'DNI') {
      return { prefix: `DNI_${dni}`, ext: '.png', example: `DNI_${dni}.png` };
    }
    if (step === 'RUC') {
      return { prefix: `RUC_${dni}`, ext: '.pdf', example: `RUC_${dni}.pdf` };
    }
    return { prefix: `LUZ_${dni}`, ext: '.pdf', example: `LUZ_${dni}.pdf` };
  }

  private getAllowedDocPrefixes(step: 'DNI' | 'RUC' | 'LUZ', dni: string, spec?: { prefix: string; ext: string }) {
    const target = spec ?? this.getDocumentoSpec(step, dni);
    const basePrefix = this.normalizarPrefijo(`${target.prefix}${target.ext}`, dni, target.ext);
    const learned = this.trainingService.getPrefijosAprendidos(step);
    const allowed = [basePrefix, ...learned].filter(value => value);
    return new Set(allowed);
  }

  private getPrefijoErrorMessage(step: 'DNI' | 'RUC' | 'LUZ', dni: string) {
    if (step === 'DNI') {
      return `Nombre del archivo inválido de DNI. Vuelve a Intentarlo`;
    }
    if (step === 'RUC') {
      return `Nombre del archivo inválido de RUC. Vuelve a Intentarlo`;
    }
    return `Nombre del archivo inválido de LUZ. Vuelve a Intentarlo`;
  }

  private trackDocumentoCargado(user: UserMock, fileName: string) {
    if (!user.documentosCargados) {
      user.documentosCargados = [];
    }
    if (!user.documentosCargados.includes(fileName)) {
      user.documentosCargados.push(fileName);
    }
  }

  private normalizarPrefijo(fileName: string, dni: string, ext: string) {
    let base = fileName;
    if (ext && base.toLowerCase().endsWith(ext)) {
      base = base.slice(0, -ext.length);
    }
    const dniIndex = base.indexOf(dni);
    if (dniIndex >= 0) {
      base = base.slice(0, dniIndex);
    }
    return base.toLowerCase().replace(/[^a-z]/g, '');
  }

  private getFileExtension(fileName: string): string {
    const lastDot = fileName.lastIndexOf('.');
    if (lastDot < 0) return '';
    return fileName.slice(lastDot).toLowerCase();
  }

  private validateDniImagen(file: FileMeta, user: UserMock): DocumentoValidation {
    const fileName = file.name || '';
    const lowerName = fileName.toLowerCase();
    const hasValidExt = this.isAllowedDocExtension(lowerName);

    if (!hasValidExt) {
      return {
        ok: false,
        error: 'Formato inválido. El DNI debe ser PNG, JPG o PDF.',
        example: `DNI_${user.dni}.png`,
        shouldLog: true
      };
    }

    const ext = this.getFileExtension(fileName);
    const prefijoNormalizado = this.normalizarPrefijo(fileName, user.dni, ext);
    const spec = this.getDocumentoSpec('DNI', user.dni);
    const allowedPrefixes = this.getAllowedDocPrefixes('DNI', user.dni, spec);
    if (!allowedPrefixes.has(prefijoNormalizado)) {
      return {
        ok: false,
        error: this.getPrefijoErrorMessage('DNI', user.dni),
        example: spec.example,
        shouldLog: true,
        prefijoNormalizado
      };
    }

    const matches = lowerName.match(/\d{8}/g);
    if (matches && !matches.includes(user.dni)) {
      return {
        ok: false,
        error: `Número de DNI inválido en el nombre del archivo.`,
        example: `DNI_${user.dni}.png`,
        shouldLog: true
      };
    }

    const signature = this.normalizarDocumentoFirma(file);
    const match = this.findDniImageMatch(file);
    if (!match) {
      const learned = this.trainingService.getEstructurasDni();
      if (signature && learned.includes(signature)) {
        return { ok: true, shouldLog: false };
      }
      return {
        ok: false,
        error: 'El archivo no parece un DNI válido o no coincide con la base de conocimiento.',
        example: 'Foto clara del DNI vigente (anverso o reverso).',
        shouldLog: true,
        estructuraNormalizada: signature
      };
    }

    if (!this.isDniStructureValid(match.image)) {
      return {
        ok: false,
        error: 'La imagen no cumple la estructura visual mínima de un DNI.',
        example: 'Asegura que la foto muestre el DNI completo y legible.',
        shouldLog: true
      };
    }

    if (match.entry.dni !== user.dni) {
      return {
        ok: false,
        error: 'El DNI de la imagen no coincide con el número ingresado.',
        example: 'Adjunta un DNI válido.',
        shouldLog: true
      };
    }

    if (!this.matchTitular(user, match.entry)) {
      return {
        ok: false,
        error: 'Los datos del DNI no coinciden con el trabajador identificado.',
        example: 'Verifica nombres y apellidos en el documento.',
        shouldLog: true
      };
    }

    if (match.entry.fechas.caducidadVisible && this.isExpired(match.entry.fechas.caducidad)) {
      return {
        ok: false,
        error: 'DNI caducado, vuelva con un DNI vigente.',
        shouldLog: true,
        isExpired: true
      };
    }

    return { ok: true, shouldLog: false };
  }

  private validateReciboLuz(file: FileMeta, user: UserMock): DocumentoValidation {
    const fileName = file.name || '';
    const lowerName = fileName.toLowerCase();
    if (!this.isAllowedDocExtension(lowerName)) {
      return {
        ok: false,
        error: 'Formato inválido. El recibo de luz debe ser PNG, JPG o PDF.',
        example: 'Recibo de luz legible con datos visibles.',
        shouldLog: false
      };
    }

    const signature = this.normalizarDocumentoFirma(file);
    const match = this.findReciboLuzMatch(file);
    if (!match) {
      const learned = this.trainingService.getEstructurasReciboLuz();
      if (signature && learned.includes(signature)) {
        return { ok: true, shouldLog: false };
      }
      return {
        ok: false,
        error: 'El recibo no coincide con una estructura conocida.',
        example: 'Recibo con proveedor, direccion y total visibles.',
        shouldLog: true,
        estructuraNormalizada: signature
      };
    }

    if (!this.isReciboStructureValid(match.image)) {
      return {
        ok: false,
        error: 'El recibo no cumple la estructura visual minima.',
        example: 'Recibo completo, con tablas y totales legibles.',
        shouldLog: true,
        estructuraNormalizada: signature
      };
    }

    const dniEntry = this.findDniEntry(user.dni);
    if (dniEntry) {
      const expected = this.normalizeAddress(dniEntry.domicilio.direccion);
      const actual = this.normalizeAddress(match.domicilio.direccion);
      if (expected && actual && expected !== actual) {
        return {
          ok: false,
          error: 'La direccion del recibo no coincide con el DNI del usuario.',
          example: 'Adjunta un recibo con la misma direccion registrada.',
          shouldLog: true
        };
      }
    }

    if (match.fechaVencimientoVisible && this.isExpired(match.fechaVencimiento)) {
      return {
        ok: false,
        error: 'Recibo de luz vencido. Vuelve con un recibo vigente.',
        shouldLog: true
      };
    }

    return { ok: true, shouldLog: false };
  }

  private findDniImageMatch(file: FileMeta): { entry: DniKnowledgeEntry; image: DniImageKnowledge } | undefined {
    const hash = (file.hash || '').toLowerCase();
    const fileName = (file.name || '').toLowerCase();

    for (const entry of DNI_KNOWLEDGE_BASE) {
      const front = entry.images.front;
      const back = entry.images.back;
      const frontName = this.basename(front.sourceFile).toLowerCase();
      const backName = this.basename(back.sourceFile).toLowerCase();

      if (hash && (front.sourceHashSha256 === hash || back.sourceHashSha256 === hash)) {
        return front.sourceHashSha256 === hash ? { entry, image: front } : { entry, image: back };
      }

      if (fileName && (frontName === fileName || backName === fileName)) {
        return frontName === fileName ? { entry, image: front } : { entry, image: back };
      }
    }

    return undefined;
  }

  private findReciboLuzMatch(file: FileMeta): ReciboLuzKnowledgeEntry | undefined {
    const hash = (file.hash || '').toLowerCase();
    const fileName = (file.name || '').toLowerCase();

    for (const entry of RECIBO_LUZ_KNOWLEDGE_BASE) {
      const imageName = this.basename(entry.image.sourceFile).toLowerCase();
      if (hash && entry.image.sourceHashSha256 === hash) {
        return entry;
      }
      if (fileName && imageName === fileName) {
        return entry;
      }
    }

    return undefined;
  }

  private isReciboStructureValid(image: ReciboLuzImageKnowledge): boolean {
    const labels = image.text.map(item => item.label.toUpperCase());
    return image.colorDominant !== 'UNKNOWN'
      && labels.includes('SUMINISTRO')
      && labels.includes('DIRECCION')
      && labels.includes('TOTAL');
  }

  private isDniStructureValid(image: DniImageKnowledge): boolean {
    if (image.side === 'FRONT') {
      return image.security.hasGuillochePattern === 'YES'
        && image.security.hasMrz === 'YES'
        && image.security.hasSignature === 'YES';
    }

    return image.security.hasFingerprint === 'YES'
      && image.security.hasBarcode === 'YES'
      && image.security.hasSufragioGrid === 'YES';
  }

  private isAllowedDocExtension(lowerName: string): boolean {
    return lowerName.endsWith('.png')
      || lowerName.endsWith('.jpg')
      || lowerName.endsWith('.jpeg')
      || lowerName.endsWith('.pdf');
  }

  private matchTitular(user: UserMock, entry: DniKnowledgeEntry): boolean {
    const userName = this.normalizeText(`${user.nombres} ${user.apellidos}`);
    const kbName = this.normalizeText(`${entry.titular.nombres} ${entry.titular.apellidos}`);
    return userName === kbName;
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


  async iniciarCapacitacionConIA(idModulo: number) {
    const manual = this.trainingService.getManual(idModulo);
    this.addBotMsg("🤖 Conectando con IA para procesar el material...");
    this.module = manual.titulo;
    try {
      this.examenActual = await this.openAIService.generarExamenReal(manual.titulo, manual.paginas);
      this.indexActual = 0;
      this.presentarPregunta();
    } catch (error) {
      this.addBotMsg("❌ Error al conectar con el motor de IA.");
    }
  }

private presentarPregunta() {
  const manual = this.trainingService.getManual(this.currentModuleIndex);
  const textoPagina = manual.paginas[this.indexActual];

  this.addBotMsg(`📖 **PÁGINA ${this.indexActual + 1} DE 10**`);
  this.addBotMsg(`_${textoPagina}_`);

  // Cambiamos el estado a READING
  this.currentTrainingStep.set('READING');

  setTimeout(() => {
    this.addBotMsg("Confirma con un **'ok'** o cualquier mensaje cuando termines de leer para iniciar la trivia de esta página. 👇");
  }, 800);
}

private lanzarPreguntaIA() {
  const item = this.examenActual[this.indexActual];

  this.addBotMsg(`❓ **EVALUACIÓN PÁG. ${this.indexActual + 1}:**`);
  this.addBotMsg(`${item.pregunta}`);
  this.addBotMsg("_Responde escribiendo detalladamente lo que comprendiste..._");

  this.currentTrainingStep.set('EXAM');
}


async procesarRespuestaIA(inputUsuario: string) {

    const user = this.currentUser();
    const item = this.examenActual[this.indexActual];
    if (!user || !item) return;

    const respuestaUser = inputUsuario.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    const palabrasClave = (item.keywords || []).map(k => k.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
    const aciertosKeywords = palabrasClave.filter(word => respuestaUser.includes(word));

    const learnedCorrect = this.kbService.isLearnedCorrect(item.id, inputUsuario);
    const esCorrecto = learnedCorrect ? true : (aciertosKeywords.length >= 1);

    // === EL CAMBIO CLAVE: GUARDAR EN EL HISTORIAL ===
    this.trainingService.registrarEventoCapacitacion(
      user.dni,
      item.pregunta,
      inputUsuario,
      esCorrecto,
      item.feedback,
      this.module,
      item.id,
    );
    // ===============================================
    this.currentUser.set({ ...user });
    // 2. Tu lógica actual de feedback en el chat
    if (esCorrecto) {
      this.aciertosExamen++; // Sumamos al puntaje global
      this.addBotMsg(learnedCorrect
        ? "✅ **Respuesta correcta (aprendido por entrenamiento del admin).**"
        : "✅ **Respuesta correcta.**"
      );
    } else {
      this.addBotMsg(`❌ **Respuesta incorrecta.**`);
      this.addBotMsg(`💡 *Feedback:* ${item.feedback}`); // Mostramos la ayuda
    }

   this.indexActual++; // Avanzamos a la siguiente de las 10 páginas

    setTimeout(() => {
      if (this.indexActual < 10) {
        this.presentarPregunta(); // Siguiente página o pregunta
      } else {
        this.mostrarResumenFinal(); // Fin del examen
      }
    }, 1500);
  }

  private mostrarResumenFinal() {
    const porcentaje = (this.aciertosExamen / 10) * 100;
    const aprobado = porcentaje >= 90;

    this.addBotMsg("🏁 **EVALUACIÓN FINALIZADA**");
    this.addBotMsg(`📊 **Nota:** ${porcentaje}% (${this.aciertosExamen}/10).`);

    if (aprobado) {
      this.addBotMsg("✅ **Aprobado.** Tu registro ha sido actualizado en el Dashboard.");
      this.actualizarProgresoUsuario('COMPLETADO');
    } else {
      this.addBotMsg("❌ **Desaprobado.** Se ha notificado a RR.HH. sobre tu resultado.");
      this.actualizarProgresoUsuario('REPROBADO');
    }

    // Lógica de bifurcación de flujos:
    if (this.isPushFlow) {
      // FLUJO 2: WhatsApp RR.HH (Notificación)
      this.addBotMsg("Gracias por completar la capacitación asignada. ¡Buen día!");
      this.currentState.set('IDLE'); // El chat termina aquí
      this.isPushFlow = false; // Reset para futuras entradas
    } else {
      // FLUJO 1: Bot de Capacitaciones (Autogestión)
      this.addBotMsg("Regresando al menú principal...");
      this.indexActual = 0;
      this.aciertosExamen = 0;

      setTimeout(() => {
        this.currentTrainingStep.set('MENU');
        this.mostrarMenuCapacitaciones(); // Vuelve al menú de opciones
      }, 2000);
    }
  }

  private actualizarProgresoUsuario(estado: 'COMPLETADO' | 'REPROBADO') {
    const user = this.currentUser();
    if (user) {
      const userInPool = USER_POOL.find(u => u.dni === user.dni);
      if (userInPool) userInPool.progreso = estado;
      this.notifService.push(user.nombres, `Finalizó con ${estado} (${this.aciertosExamen}/10)`);
    }
  }


  private async prepararExamenesConIA() {
    const modulos = this.trainingService.getModulesList(); // ['Ciberseguridad Corporativa 2026', ...]

    for (const titulo of modulos) {
      // Esto llenará el LocalStorage con tu data dummy automáticamente
      try {
        await this.openAIService.generarExamenReal(titulo, []);
      } catch (e) {
        console.warn("Módulo no encontrado en mock-exams:", titulo);
      }
    }
  }

  private mostrarMenuCapacitaciones() {
    // 1. Llamamos al método sin argumentos para obtener el array de títulos
    // 2. Tipamos explícitamente (t: string, i: number) para eliminar el error TS7006
    const opciones = this.trainingService.getModulesList().map((t: string, i: number) => {
      return `${i + 1}. ${t}`;
    });

    this.messages.update(prev => [...prev, {
      text: 'Selecciona el módulo que deseas realizar hoy:',
      sender: 'bot',
      timestamp: new Date(),
      type: 'options',
      options: opciones
    }]);
  }

  private checkPendingPush(dni: string): boolean {
    const pending = localStorage.getItem(`pending_push_${dni}`);

    if (pending) {
      const { moduloId, mensaje } = JSON.parse(pending);

      // 1. Limpiamos el almacenamiento para que no salte cada vez que entra
      localStorage.removeItem(`pending_push_${dni}`);

      // 2. Marcamos que estamos en el flujo de WhatsApp Directo
      this.isPushFlow = true;
      this.currentModuleIndex = 3;
      this.currentState.set('TRAINING');
      this.currentTrainingStep.set('PUSH_READING'); // Nuevo paso de espera de "SI"

      // 3. Simulación de llegada de mensaje de RR.HH.
      setTimeout(() => {
        this.addBotMsg("🔔 **NOTIFICACIÓN DE RR.HH.**");
        this.addBotMsg(`_"${mensaje}"_`);

        // Enviamos el "Archivo"
        this.messages.update(prev => [...prev, {
          text: '📄 Guia_Capacitacion_Oficial.pdf',
          sender: 'bot',
          timestamp: new Date(),
          type: 'file'
        }]);

        setTimeout(() => {
          this.addBotMsg("¿Estás listo para iniciar la capacitación? (Recuerda leer el documento antes). Responde **'SI'** para empezar.");
        }, 1000);
      }, 1500);

      return true;
    }
    return false;
  }


}
