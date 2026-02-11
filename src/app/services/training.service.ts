import { inject, Injectable, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { USER_POOL } from '../data/user-pool';
import { UserLog } from '../models/user.model';
import { PDF_DATA } from '../data/mock-pdf-data';
import { PreguntaExamen } from './openai-examen.service';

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
    modulo: string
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

        // 🔥 NUEVO
        preguntaOriginal: pregunta,
        respuestaUsuario: respuestaUsuario
        
      };

      // Se inserta al inicio para que en el dashboard aparezca lo más reciente primero
      usuario.historial.unshift(nuevoLog);

      if (this.isBrowser) {
        localStorage.setItem('RETAIL_USER_DB', JSON.stringify(USER_POOL));
      }

      console.log(`Log registrado para ${usuario.nombres}:`, nuevoLog);
    }
  }

  aprenderRespuesta(
    tituloExamen: string,
    preguntaTexto: string,
    nuevaRespuesta: string
  ) {

    const storageKey = `examen_${tituloExamen.replace(/\s/g, '_')}`;
    const cached = localStorage.getItem(storageKey);

    if (!cached) {
      console.warn("No existe el examen en cache");
      return;
    }

    const parsed = JSON.parse(cached);
    const preguntas = parsed.data as PreguntaExamen[];

    const pregunta = preguntas.find(p => p.pregunta === preguntaTexto);

    if (!pregunta) {
      console.warn("No se encontró la pregunta");
      return;
    }

    // normalizamos igual que en evaluación
    const normalized = nuevaRespuesta
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim();

    pregunta.learnedKeywords = pregunta.learnedKeywords || [];

    if (!pregunta.learnedKeywords.includes(normalized)) {
      pregunta.learnedKeywords.push(normalized);
    }

    // guardar nuevamente el examen actualizado
    localStorage.setItem(storageKey, JSON.stringify(parsed));

    console.log("🧠 IA aprendió:", normalized);
  }

  corregirRespuestaDesdeAdmin(
    dni: string,
    log: UserLog
  ) {
    if (!log.preguntaOriginal || !log.respuestaUsuario || !log.capacitacion) {
      console.warn("Log incompleto para aprendizaje");
      return;
    }

    const usuario = USER_POOL.find(u => u.dni === dni);
    if (!usuario) return;

    // enseñar a la IA
    this.aprenderRespuesta(
      log.capacitacion,
      log.preguntaOriginal,
      log.respuestaUsuario
    );

    // marcar como corregido
    log.fueCorregido = true;
    log.veredictoIA = 'CORRECTO';
    log.feedbackIA = '';

    if (this.isBrowser) {
      localStorage.setItem('RETAIL_USER_DB', JSON.stringify(USER_POOL));
    }

    console.log("✅ Respuesta corregida y aprendida por IA");
  }


}