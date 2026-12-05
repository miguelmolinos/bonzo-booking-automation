import { BONZO_LOCATION } from '../config/rooms.mjs';

const SPANISH_MONTHS = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

const HTML_ENTITIES = {
  '&#8364;': '€',
  '&euro;': '€',
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#9632;': '■',
};

/**
 * Decodifica entidades HTML habituales en los correos generados por Pinpoint Booking System (DOPBSP).
 * @param {string} input
 */
export function decodeHtmlEntities(input = '') {
  let out = String(input);
  for (const [entity, char] of Object.entries(HTML_ENTITIES)) {
    out = out.replaceAll(entity, char);
  }
  out = out.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  return out;
}

/**
 * Elimina etiquetas HTML conservando saltos legibles.
 * @param {string} html
 */
export function stripHtml(html = '') {
  return decodeHtmlEntities(
    String(html)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Clasifica el estado real del correo de Bonzo Locales de Ensayo (DOPBSP).
 * Estados verificados en correos reales de info@bonzolocalesdeensayo.com:
 *  - "approved":  "Tu solicitud de reserva de sala ha sido aprobada."
 *  - "pending":   "Tu solicitud de reserva de sala ha sido enviada"
 *  - "cancelled": "Tu solicitud de reserva de sala ha sido cancelada."
 *  - "rejected":  "Tu solicitud de reserva de sala ha sido rechazada."
 *
 * @param {string} subject
 * @param {string} body
 * @returns {'approved'|'pending'|'cancelled'|'rejected'|'unknown'}
 */
export function classifyBonzoEmailStatus(subject = '', body = '') {
  const text = `${subject}\n${body.slice(0, 400)}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (text.includes('ha sido aprobada') || text.includes('reserva confirmada')) {
    return 'approved';
  }
  if (text.includes('ha sido cancelada')) {
    return 'cancelled';
  }
  if (text.includes('ha sido rechazada')) {
    return 'rejected';
  }
  if (text.includes('ha sido enviada') || text.includes('espera confirmacion')) {
    return 'pending';
  }
  return 'unknown';
}

/**
 * Extrae pares clave -> valor de las tablas HTML de DOPBSP.
 * Soporta el HTML ligeramente malformado que genera DOPBSP (`<span>...</em></td>`).
 *
 * @param {string} htmlOrText
 * @returns {Record<string, string>}
 */
export function extractTableFields(htmlOrText = '') {
  const fields = {};
  const rowRegex = /<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi;
  let match;

  while ((match = rowRegex.exec(htmlOrText)) !== null) {
    const key = stripHtml(match[1]);
    const value = stripHtml(match[2]);
    if (key) {
      fields[key] = value;
    }
  }

  return fields;
}

/**
 * Convierte una fecha en español de Bonzo (p.ej. "22 Noviembre 2026" o "08 Octubre 2026")
 * a formato ISO YYYY-MM-DD.
 *
 * @param {string} rawDate
 * @returns {string}
 */
export function parseSpanishDate(rawDate) {
  if (!rawDate) {
    throw new Error('Fecha de reserva vacía en el correo.');
  }

  const trimmed = rawDate.trim();
  // Caso ISO ya formateado (YYYY-MM-DD)
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // Caso DD/MM/YYYY o DD-MM-YYYY
  const numericMatch = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (numericMatch) {
    const [, dd, mm, yyyy] = numericMatch;
    return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  }

  // Caso Bonzo DOPBSP: "22 Noviembre 2026" o "22 de Noviembre de 2026"
  const normalized = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const textMatch = normalized.match(/^(\d{1,2})\s+(?:de\s+)?([a-z]+)\s+(?:de\s+)?(\d{4})$/);
  if (!textMatch) {
    throw new Error(`Formato de fecha no reconocido: "${rawDate}"`);
  }

  const day = Number(textMatch[1]);
  const month = SPANISH_MONTHS[textMatch[2]];
  const year = Number(textMatch[3]);

  if (!month || day < 1 || day > 31) {
    throw new Error(`Fecha inválida en correo Bonzo: "${rawDate}"`);
  }

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Normaliza una hora ("19:00", "24:00", "9:00") y maneja el caso borde de medianoche ("24:00" -> día siguiente 00:00).
 *
 * @param {string} dateIso YYYY-MM-DD
 * @param {string} timeRaw HH:MM
 * @returns {{ dateIso: string, timeHHMM: string, localDateTime: string }}
 */
export function normalizeLocalDateTime(dateIso, timeRaw) {
  const match = String(timeRaw || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new Error(`Hora inválida en correo Bonzo: "${timeRaw}"`);
  }

  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  let targetDate = dateIso;

  if (hours === 24 && minutes === 0) {
    const [y, m, d] = dateIso.split('-').map(Number);
    const nextDay = new Date(Date.UTC(y, m - 1, d + 1));
    targetDate = nextDay.toISOString().slice(0, 10);
    hours = 0;
  } else if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Hora fuera de rango: "${timeRaw}"`);
  }

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  return {
    dateIso: targetDate,
    timeHHMM: `${hh}:${mm}`,
    localDateTime: `${targetDate}T${hh}:${mm}:00`,
  };
}

/**
 * Parsea un correo completo de Bonzo Locales de Ensayo y devuelve un objeto estructurado.
 *
 * @param {{ subject: string, from?: string, dateHeader?: string, body: string, messageId?: string }} email
 */
export function parseBonzoEmail(email) {
  const status = classifyBonzoEmailStatus(email.subject, email.body);
  const fields = extractTableFields(email.body);

  const getField = (...candidates) => {
    for (const candidate of candidates) {
      if (fields[candidate] !== undefined) return fields[candidate];
    }
    const normalizedKeys = Object.entries(fields);
    for (const candidate of candidates) {
      const target = candidate.toLowerCase();
      const found = normalizedKeys.find(([k]) => k.toLowerCase().includes(target));
      if (found) return found[1];
    }
    return '';
  };

  const reservationId = getField('ID de Reserva');
  const roomId = getField('ID de Sala');
  const roomName = getField('Sala');
  const rawDate = getField('Día reservado', 'Dia reservado', 'Fecha');
  const startTimeRaw = getField('De (hora)', 'Hora inicio');
  const endTimeRaw = getField('A (hora)', 'Hora fin');
  const price = getField('Precio');
  const total = getField('Total') || price;
  const paymentMethod = getField('Forma de Pago');
  const discount = getField('Descuento total');
  const firstName = getField('Nombre');
  const lastName = getField('Apellidos');
  const customerEmail = getField('Email');
  const phone = getField('Móvil', 'Movil', 'Teléfono');
  const rawNotes = getField('Mensaje (Backline, Notas..)', 'Mensaje');
  const notes =
    rawNotes && !/form field was not completed/i.test(rawNotes) ? rawNotes : '';

  const dateIso = rawDate ? parseSpanishDate(rawDate) : null;
  const start = dateIso && startTimeRaw ? normalizeLocalDateTime(dateIso, startTimeRaw) : null;
  const end = dateIso && endTimeRaw ? normalizeLocalDateTime(dateIso, endTimeRaw) : null;

  return {
    messageId: email.messageId || null,
    status,
    reservationId,
    roomId,
    roomName,
    rawDate,
    dateIso,
    startTime: start?.timeHHMM || null,
    endTime: end?.timeHHMM || null,
    startLocalDateTime: start?.localDateTime || null,
    endLocalDateTime: end?.localDateTime || null,
    price,
    discount,
    total,
    paymentMethod,
    customer: {
      fullName: [firstName, lastName].filter(Boolean).join(' ').trim(),
      email: customerEmail,
      phone,
    },
    notes,
    location: BONZO_LOCATION.address,
  };
}

/**
 * Construye el payload de evento compatible con la API de Google Calendar v3
 * a partir de una reserva parseada de Bonzo.
 *
 * @param {ReturnType<typeof parseBonzoEmail>} booking
 * @param {{ bandName?: string, attendees?: string[], timeZone?: string }} options
 */
export function buildCalendarEventResource(booking, options = {}) {
  if (!booking.startLocalDateTime || !booking.endLocalDateTime || !booking.roomName) {
    throw new Error(
      `Datos incompletos para crear evento de calendario (ID=${booking.reservationId || 'N/A'}).`
    );
  }

  const timeZone = options.timeZone || 'Europe/Madrid';
  const bandSuffix = options.bandName ? ` (${options.bandName})` : '';
  const summary = `Ensayo - ${booking.roomName}${bandSuffix}`;

  const descriptionLines = [
    'Reserva confirmada en Bonzo Locales de Ensayo',
    '',
    `• Sala: ${booking.roomName}`,
    `• ID de Reserva: #${booking.reservationId || 'N/A'}`,
    `• Fecha: ${booking.rawDate || booking.dateIso}`,
    `• Horario: ${booking.startTime} - ${booking.endTime}`,
    booking.total ? `• Importe total: ${booking.total}${booking.discount ? ` (Descuento: ${booking.discount})` : ''}` : null,
    booking.paymentMethod ? `• Forma de pago: ${booking.paymentMethod}` : null,
    booking.customer.fullName ? `• Reservado a nombre de: ${booking.customer.fullName}` : null,
    booking.notes ? `• Notas / Backline: ${booking.notes}` : null,
    '',
    `Teléfono del local: ${BONZO_LOCATION.phone}`,
    `Web: ${BONZO_LOCATION.website}`,
  ].filter((line) => line !== null);

  const attendees = (options.attendees || [])
    .map((email) => email.trim())
    .filter(Boolean)
    .map((email) => ({ email }));

  const event = {
    summary,
    location: booking.location || BONZO_LOCATION.address,
    description: descriptionLines.join('\n'),
    start: {
      dateTime: booking.startLocalDateTime,
      timeZone,
    },
    end: {
      dateTime: booking.endLocalDateTime,
      timeZone,
    },
    reminders: {
      useDefault: false,
      overrides: [
        { method: 'popup', minutes: 60 },
        { method: 'popup', minutes: 1440 },
      ],
    },
    extendedProperties: {
      private: {
        source: 'bonzo-booking-automation',
        bonzoReservationId: String(booking.reservationId || ''),
        bonzoRoomId: String(booking.roomId || ''),
        bonzoMessageId: String(booking.messageId || ''),
      },
    },
  };

  if (attendees.length > 0) {
    event.attendees = attendees;
  }

  return event;
}
