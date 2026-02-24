export type DniSide = 'FRONT' | 'BACK';
export type VisualFlag = 'YES' | 'NO' | 'UNKNOWN';

export interface DniTextBlock {
  label: string;
  value: string;
}

export interface DniSecurityFeatures {
  hasCoatOfArms: VisualFlag;
  hasGuillochePattern: VisualFlag;
  hasMicrotext: VisualFlag;
  hasHologram: VisualFlag;
  hasGhostPhoto: VisualFlag;
  hasMrz: VisualFlag;
  hasSignature: VisualFlag;
  hasFingerprint: VisualFlag;
  hasBarcode: VisualFlag;
  hasSufragioGrid: VisualFlag;
}

export interface DniImageKnowledge {
  side: DniSide;
  sourceFile: string;
  sourceHashSha256: string;
  region: 'TOP' | 'BOTTOM';
  colorDominant: string;
  security: DniSecurityFeatures;
  text: DniTextBlock[];
  layoutNotes: string[];
}

export interface DniKnowledgeEntry {
  dni: string;
  dniCheckDigit: string;
  titular: {
    nombres: string;
    apellidos: string;
  };
  personal: {
    sexo: 'F' | 'M';
    estadoCivil: string;
    nacimiento: string;
    ubigeoNacimiento: string;
  };
  fechas: {
    inscripcion: string;
    emision: string;
    caducidad: string;
    caducidadVisible: boolean;
  };
  domicilio: {
    direccion: string;
    departamento: string;
    provincia: string;
    distrito: string;
  };
  observaciones: {
    donacionOrganos: string;
    grupoVotacion: string;
  };
  images: {
    front: DniImageKnowledge;
    back: DniImageKnowledge;
  };
}

export const DNI_KNOWLEDGE_BASE: DniKnowledgeEntry[] = [
  {
    dni: '75143621',
    dniCheckDigit: '7',
    titular: {
      nombres: 'Kathia Janeth',
      apellidos: 'Medina Rodriguez'
    },
    personal: {
      sexo: 'F',
      estadoCivil: 'S',
      nacimiento: '2005-12-23',
      ubigeoNacimiento: '20104'
    },
    fechas: {
      inscripcion: '2010-10-21',
      emision: '2022-09-14',
      caducidad: '2030-01-26',
      caducidadVisible: true
    },
    domicilio: {
      direccion: 'CALLE DESCARTES 192 URB. LA NORIA',
      departamento: 'LA LIBERTAD',
      provincia: 'TRUJILLO',
      distrito: 'TRUJILLO'
    },
    observaciones: {
      donacionOrganos: 'NO',
      grupoVotacion: '214328'
    },
    images: {
      front: {
        side: 'FRONT',
        sourceFile: 'public/mock-dni/dni_75143621.png',
        sourceHashSha256: '5e3ff38736094b1cbe1318381a2254da5023676f6ce397def797382f557ae57d',
        region: 'TOP',
        colorDominant: 'AZUL',
        security: {
          hasCoatOfArms: 'YES',
          hasGuillochePattern: 'YES',
          hasMicrotext: 'UNKNOWN',
          hasHologram: 'UNKNOWN',
          hasGhostPhoto: 'YES',
          hasMrz: 'YES',
          hasSignature: 'YES',
          hasFingerprint: 'NO',
          hasBarcode: 'NO',
          hasSufragioGrid: 'NO'
        },
        text: [
          { label: 'DOCUMENTO', value: 'DOCUMENTO NACIONAL DE IDENTIDAD' },
          { label: 'DNI', value: '75143621' },
          { label: 'PRIMER APELLIDO', value: 'MEDINA' },
          { label: 'SEGUNDO APELLIDO', value: 'RODRIGUEZ' },
          { label: 'PRE NOMBRES', value: 'KATHIA JANETH' },
          { label: 'NACIMIENTO', value: '23 12 2005' },
          { label: 'SEXO', value: 'F' },
          { label: 'ESTADO CIVIL', value: 'S' },
          { label: 'FECHA INSCRIPCION', value: '21 10 2010' },
          { label: 'FECHA EMISION', value: '14 09 2022' },
          { label: 'FECHA CADUCIDAD', value: '26 01 2030' }
        ],
        layoutNotes: [
          'Foto principal en el lado izquierdo.',
          'Firma manuscrita en el lado derecho.',
          'MRZ visible en el borde inferior.'
        ]
      },
      back: {
        side: 'BACK',
        sourceFile: 'public/mock-dni/dni_75143621.png',
        sourceHashSha256: '5e3ff38736094b1cbe1318381a2254da5023676f6ce397def797382f557ae57d',
        region: 'BOTTOM',
        colorDominant: 'AZUL',
        security: {
          hasCoatOfArms: 'NO',
          hasGuillochePattern: 'YES',
          hasMicrotext: 'UNKNOWN',
          hasHologram: 'UNKNOWN',
          hasGhostPhoto: 'NO',
          hasMrz: 'NO',
          hasSignature: 'YES',
          hasFingerprint: 'YES',
          hasBarcode: 'YES',
          hasSufragioGrid: 'YES'
        },
        text: [
          { label: 'DEPARTAMENTO', value: 'LA LIBERTAD' },
          { label: 'PROVINCIA', value: 'TRUJILLO' },
          { label: 'DISTRITO', value: 'TRUJILLO' },
          { label: 'DIRECCION', value: 'CALLE DESCARTES 192 URB. LA NORIA' },
          { label: 'DONACION DE ORGANOS', value: 'NO' },
          { label: 'GRUPO DE VOTACION', value: '214328' }
        ],
        layoutNotes: [
          'Recuadro de constancia de sufragio en la parte superior.',
          'Huella dactilar en el lado derecho.',
          'Codigo de barras en la parte inferior.'
        ]
      }
    }
  }
];
