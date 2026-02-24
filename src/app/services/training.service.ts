import { inject, Injectable, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { USER_POOL } from '../data/user-pool';
import { UserLog } from '../models/user.model';
import { PDF_DATA } from '../data/mock-pdf-data';

@Injectable({ providedIn: 'root' })
export class TrainingService {

  private platformId = inject(PLATFORM_ID);
  private isBrowser = isPlatformBrowser(this.platformId);

  private modules = [
    { id: 0, titulo: 'Ciberseguridad Corporativa 2026', paginas: PDF_DATA.CIBERSEGURIDAD },
    { id: 1, titulo: 'Hostigamiento Sexual Laboral', paginas: PDF_DATA.HOSTIGAMIENTO },
    { id: 2, titulo: 'Sostenibilidad y Residuos', paginas: PDF_DATA.SOSTENIBILIDAD }
  ];

  private modulesSchedule = [
    { id: 0, titulo: 'Herramienta IA para Developers', paginas: PDF_DATA.IADEVELOPER }
  ];

  constructor() {
    this.cargarPoolDesdeStorage();
  }

  private cargarPoolDesdeStorage() {
    if (this.isBrowser) {
      const saved = localStorage.getItem('RETAIL_USER_DB');
      if (saved) {
        const data = JSON.parse(saved);
        USER_POOL.length = 0; 
        USER_POOL.push(...data);
      }
    }
  }

  getModulesList(): any[] {
    return this.modules.map(m => m.titulo);
  }

  getManual(index: number) {
    return (index >= 3) ? this.modulesSchedule[0] : this.modules[index];
  }

  /**
   * REGISTRO DE EVENTOS:
   * Guarda cada interacción del examen en el historial del usuario.
   */
  registrarEventoCapacitacion(
    dni: string, 
    pregunta: string, 
    respuestaUsuario: string, 
    esCorrecta: boolean, 
    feedbackIA: string,
    modulo: string,
    questionId?: string
  ) {
    const usuario = USER_POOL.find(u => u.dni === dni);
    if (usuario) {

      // Inicializamos el historial si no existe
      if (!usuario.historial) {
        usuario.historial = [];
      }

      const nuevoLog: UserLog = {
        fecha: new Date(),
        fechaString: new Date().toLocaleString('es-PE', { 
          day: '2-digit', 
          month: 'short', 
          hour: '2-digit', 
          minute: '2-digit' 
        }).toUpperCase(),
        evento: 'EXAMEN_IA',
        detalle: `Pregunta: ${pregunta} | Respuesta: "${respuestaUsuario}"`,
        veredictoIA: esCorrecta ? 'CORRECTO' : 'INCORRECTO',
        feedbackIA: esCorrecta ? '' : feedbackIA,
        fueCorregido: false,
        capacitacion: modulo,
        questionId,
        preguntaRaw: pregunta,
        respuestaRaw: respuestaUsuario
      };

      // Se inserta al inicio para que en el dashboard aparezca lo más reciente primero
      usuario.historial.unshift(nuevoLog);

      this.persistUserPool();

      console.log(`Log registrado para ${usuario.nombres}:`, nuevoLog);
    }
  }

  registrarEventoDocumento(
    dni: string,
    tipoDocumento: 'DNI' | 'RUC' | 'LUZ',
    nombreArchivo: string,
    veredicto: 'CORRECTO' | 'INCORRECTO' = 'CORRECTO',
    feedback: string = 'Archivo recibido',
    prefijoNormalizado?: string,
    estructuraNormalizada?: string,
    previewUrl?: string
  ) {
    const usuario = USER_POOL.find(u => u.dni === dni);
    if (!usuario) return;

    if (!usuario.historial) {
      usuario.historial = [];
    }

    const etiqueta = tipoDocumento === 'LUZ' ? 'RECIBO DE LUZ' : tipoDocumento;
    const nuevoLog: UserLog = {
      fecha: new Date(),
      fechaString: new Date().toLocaleString('es-PE', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      }).toUpperCase(),
      evento: 'DOCUMENTO',
      detalle: `Documento ${etiqueta}: ${nombreArchivo}`,
      veredictoIA: veredicto,
      feedbackIA: feedback,
      fueCorregido: false,
      capacitacion: 'DOCUMENTACIÓN',
      docTipo: tipoDocumento,
      docPrefijoNormalizado: prefijoNormalizado,
      docEstructuraNormalizada: estructuraNormalizada,
      docNombre: nombreArchivo,
      docPreviewUrl: previewUrl
    };

    usuario.historial.unshift(nuevoLog);

    this.persistUserPool();
  }

  private persistUserPool() {
    if (!this.isBrowser) return;
    const sanitized = USER_POOL.map(user => ({
      ...user,
      historial: user.historial?.map(log => log.docPreviewUrl ? { ...log, docPreviewUrl: undefined } : log)
    }));
    try {
      localStorage.setItem('RETAIL_USER_DB', JSON.stringify(sanitized));
    } catch {
      // Evita romper el flujo si el storage excede la cuota.
    }
  }

  getPrefijosAprendidos(tipoDocumento: 'DNI' | 'RUC' | 'LUZ'): string[] {
    if (!this.isBrowser) return [];
    const raw = localStorage.getItem('RETAIL_DOC_PREFIXES');
    if (!raw) return [];
    try {
      const data = JSON.parse(raw);
      return Array.isArray(data?.[tipoDocumento]) ? data[tipoDocumento] : [];
    } catch {
      return [];
    }
  }

  aprenderPrefijoDocumento(tipoDocumento: 'DNI' | 'RUC' | 'LUZ', prefijoNormalizado: string) {
    if (!this.isBrowser) return;
    const raw = localStorage.getItem('RETAIL_DOC_PREFIXES');
    let data: Record<string, string[]> = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = {};
    }

    const list = Array.isArray(data[tipoDocumento]) ? data[tipoDocumento] : [];
    if (!list.includes(prefijoNormalizado)) {
      list.push(prefijoNormalizado);
      data[tipoDocumento] = list;
      localStorage.setItem('RETAIL_DOC_PREFIXES', JSON.stringify(data));
    }
  }

  getEstructurasReciboLuz(): string[] {
    if (!this.isBrowser) return [];
    const raw = localStorage.getItem('RETAIL_LUZ_STRUCTURES');
    if (!raw) return [];
    try {
      const data = JSON.parse(raw);
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  aprenderEstructuraReciboLuz(estructuraNormalizada: string) {
    if (!this.isBrowser || !estructuraNormalizada) return;
    const raw = localStorage.getItem('RETAIL_LUZ_STRUCTURES');
    let list: string[] = [];
    try {
      list = raw ? JSON.parse(raw) : [];
    } catch {
      list = [];
    }
    if (!list.includes(estructuraNormalizada)) {
      list.push(estructuraNormalizada);
      localStorage.setItem('RETAIL_LUZ_STRUCTURES', JSON.stringify(list));
    }
  }

  getEstructurasDni(): string[] {
    if (!this.isBrowser) return [];
    const raw = localStorage.getItem('RETAIL_DNI_STRUCTURES');
    if (!raw) return [];
    try {
      const data = JSON.parse(raw);
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  aprenderEstructuraDni(estructuraNormalizada: string) {
    if (!this.isBrowser || !estructuraNormalizada) return;
    const raw = localStorage.getItem('RETAIL_DNI_STRUCTURES');
    let list: string[] = [];
    try {
      list = raw ? JSON.parse(raw) : [];
    } catch {
      list = [];
    }
    if (!list.includes(estructuraNormalizada)) {
      list.push(estructuraNormalizada);
      localStorage.setItem('RETAIL_DNI_STRUCTURES', JSON.stringify(list));
    }
  }
}
