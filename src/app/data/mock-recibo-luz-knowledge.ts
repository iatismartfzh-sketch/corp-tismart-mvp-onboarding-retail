export type ReciboColor = 'LILA' | 'AZUL' | 'VERDE' | 'GRIS' | 'UNKNOWN';

export interface ReciboTextBlock {
  label: string;
  value: string;
}

export interface ReciboLuzImageKnowledge {
  sourceFile: string;
  sourceHashSha256: string;
  colorDominant: ReciboColor;
  layoutNotes: string[];
  text: ReciboTextBlock[];
}

export interface ReciboLuzKnowledgeEntry {
  suministro: string;
  recibo: string;
  proveedor: string;
  periodo: string;
  fechaEmision: string;
  fechaVencimiento: string;
  fechaVencimientoVisible: boolean;
  total: string;
  titular: {
    nombres: string;
    apellidos: string;
  };
  domicilio: {
    direccion: string;
    departamento: string;
    provincia: string;
    distrito: string;
  };
  image: ReciboLuzImageKnowledge;
}

export const RECIBO_LUZ_KNOWLEDGE_BASE: ReciboLuzKnowledgeEntry[] = [
  {
    suministro: '46478750',
    recibo: '5501-69704445',
    proveedor: 'HIDRANDINA',
    periodo: '2025-06',
    fechaEmision: '2025-06-24',
    fechaVencimiento: '2025-07-13',
    fechaVencimientoVisible: false,
    total: '100.80',
    titular: {
      nombres: 'ROSARIO DEL PILAR',
      apellidos: 'PEREZ RODRIGUEZ'
    },
    domicilio: {
      direccion: 'CALLE DESCARTES 0192 URB. LA NORIA',
      departamento: 'LA LIBERTAD',
      provincia: 'TRUJILLO',
      distrito: 'TRUJILLO'
    },
    image: {
      sourceFile: 'public/mock-recibos/recibo_luz_42506726.png',
      sourceHashSha256: 'e8e3ff97ff3ee7f0ccb5e86b792c34e16ae909b6f5c9b91e2c899eaf8573c814',
      colorDominant: 'LILA',
      layoutNotes: [
        'Logo HIDRANDINA en la parte superior derecha.',
        'Tabla de datos del suministro a la izquierda.',
        'Tabla de importes facturados a la derecha.',
        'Codigo QR en el pie del recibo.'
      ],
      text: [
        { label: 'RECIBO', value: '5501-69704445' },
        { label: 'SUMINISTRO', value: '46478750' },
        { label: 'PROVEEDOR', value: 'HIDRANDINA' },
        { label: 'TITULAR', value: 'PEREZ RODRIGUEZ, ROSARIO DEL PILAR' },
        { label: 'DIRECCION', value: 'CALLE DESCARTES 0192 URB. LA NORIA' },
        { label: 'PERIODO', value: 'JUNIO-2025' },
        { label: 'VENCIMIENTO', value: '13/07/2025' },
        { label: 'TOTAL', value: '100.80' }
      ]
    }
  }
];
