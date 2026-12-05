/**
 * ============================================================================
 * BONZO LOCALES DE ENSAYO -> GOOGLE CALENDAR (Google Apps Script Serverless)
 * ============================================================================
 *
 * Monitoriza automáticamente la bandeja de entrada de Gmail buscando correos
 * de confirmación de BONZO locales de ensayo (info@bonzolocalesdeensayo.com)
 * y sincroniza las reservas aprobadas (y cancelaciones) con Google Calendar.
 *
 * Ventaja clave:
 *  Bonzo valida manualmente las reservas de "Pago en instalaciones" (pueden
 *  pasar minutos u horas entre el correo "ha sido enviada" y "ha sido aprobada.").
 *  Este script corre 24/7 gratis en tu propia cuenta de Google sin servidores
 *  ni archivos de credenciales OAuth.
 *
 * Instalación rápida (2 minutos):
 *  1. Ve a https://script.google.com con la cuenta donde recibes los correos de Bonzo.
 *  2. Crea un proyecto nuevo ("Bonzo Calendar Sync") y pega este archivo.
 *  3. Ajusta CONFIG abajo (nombre de banda e invitados opcionales).
 *  4. Ejecuta `probarEnDryRun()` para comprobar que detecta tus reservas reales sin crear nada.
 *  5. Ejecuta `instalarTriggerCada5Min()` una sola vez y acepta los permisos de Gmail/Calendar.
 */

const CONFIG = {
  // 'primary' usa tu calendario principal de Google Calendar
  CALENDAR_ID: 'primary',

  // Opcional: nombre de tu banda para el título -> "Ensayo - Sala 2 Canciller (Mi Banda)"
  BAND_NAME: '',

  // Opcional: lista de correos de los integrantes de la banda
  // Ejemplo: ['bateria@gmail.com', 'bajista@gmail.com']
  BAND_ATTENDEES: [],

  // false = crea el evento listo con los invitados sin enviar email automático todavía
  // true  = envía invitación por correo inmediatamente al crear el evento
  SEND_INVITES: false,

  // Acción si llega un correo de Bonzo "Tu solicitud de reserva de sala ha sido cancelada."
  // 'cancel' -> antepone [CANCELADO] al título del evento
  // 'delete' -> elimina el evento del calendario
  CANCELLED_EVENT_ACTION: 'cancel',

  // Etiqueta de Gmail usada para no reprocesar correos ya sincronizados
  PROCESSED_LABEL: 'Bonzo/Procesado',

  // Ventana de búsqueda en días
  LOOKBACK_DAYS: 30,

  // Dirección fija de Bonzo Locales de Ensayo
  LOCATION:
    'Bonzo Locales de Ensayo, Calle Bruselas 5D, Polígono Industrial Európolis, 28232 Las Rozas de Madrid',
  PHONE: '918 311 991',
  WEBSITE: 'https://www.bonzolocalesdeensayo.com/',
};

const SPANISH_MONTHS = {
  enero: 0,
  febrero: 1,
  marzo: 2,
  abril: 3,
  mayo: 4,
  junio: 5,
  julio: 6,
  agosto: 7,
  septiembre: 8,
  setiembre: 8,
  octubre: 9,
  noviembre: 10,
  diciembre: 11,
};

/**
 * Función principal ejecutada automáticamente por el trigger cada 5 minutos.
 */
function sincronizarReservasBonzo() {
  ejecutarSincronizacion_(false);
}

/**
 * Modo prueba seguro: lee tus correos de Bonzo y muestra en el log qué haría
 * SIN crear eventos ni etiquetar mensajes.
 */
function probarEnDryRun() {
  ejecutarSincronizacion_(true);
}

/**
 * Instala el disparador automático cada 5 minutos (evitando duplicar triggers).
 */
function instalarTriggerCada5Min() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const trigger of triggers) {
    if (trigger.getHandlerFunction() === 'sincronizarReservasBonzo') {
      ScriptApp.deleteTrigger(trigger);
    }
  }

  ScriptApp.newTrigger('sincronizarReservasBonzo')
    .timeBased()
    .everyMinutes(5)
    .create();

  Logger.log('✅ Trigger instalado: sincronizarReservasBonzo se ejecutará cada 5 minutos.');
}

/**
 * Lógica principal de lectura de Gmail y creación/actualización en Google Calendar.
 * @param {boolean} dryRun
 */
function ejecutarSincronizacion_(dryRun) {
  const calendar =
    CONFIG.CALENDAR_ID === 'primary'
      ? CalendarApp.getDefaultCalendar()
      : CalendarApp.getCalendarById(CONFIG.CALENDAR_ID);

  if (!calendar) {
    throw new Error('No se encontró el calendario configurado: ' + CONFIG.CALENDAR_ID);
  }

  const label = dryRun ? null : getOrCreateLabel_(CONFIG.PROCESSED_LABEL);
  const processedStore = cargarMensajesProcesados_();
  // No filtramos por -label en la búsqueda porque Gmail puede agrupar varias reservas
  // con el mismo asunto ("...ha sido aprobada.") dentro del mismo hilo.
  const query =
    'from:info@bonzolocalesdeensayo.com newer_than:' + CONFIG.LOOKBACK_DAYS + 'd';

  const threads = GmailApp.search(query, 0, 25);
  if (threads.length === 0) {
    Logger.log('Sin correos de Bonzo en los últimos ' + CONFIG.LOOKBACK_DAYS + ' días.');
    return;
  }

  // Recoger todos los mensajes aún no procesados y ordenarlos del más antiguo al más reciente
  const pendingMessages = [];
  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      const msgId = msg.getId();
      if (processedStore[msgId]) continue;
      if (msg.getFrom().toLowerCase().indexOf('bonzolocalesdeensayo.com') !== -1) {
        pendingMessages.push({ thread, msg, msgId });
      }
    }
  }

  if (pendingMessages.length === 0) {
    Logger.log('Sin mensajes nuevos de Bonzo por procesar.');
    return;
  }

  pendingMessages.sort((a, b) => a.msg.getDate().getTime() - b.msg.getDate().getTime());

  let storeChanged = false;

  for (const item of pendingMessages) {
    const { thread, msg, msgId } = item;
    const subject = msg.getSubject() || '';
    const htmlBody = msg.getBody() || '';
    const booking = parsearCorreoBonzo_(subject, htmlBody);

    if (booking.status === 'pending') {
      Logger.log(
        '⏳ Pendiente de aprobación: #' +
          booking.reservationId +
          ' - ' +
          booking.roomName +
          ' (' +
          booking.rawDate +
          ' ' +
          booking.startTime +
          '-' +
          booking.endTime +
          ')'
      );
      if (!dryRun) {
        processedStore[msgId] = Date.now();
        storeChanged = true;
      }
      continue;
    }

    if (booking.status === 'rejected') {
      Logger.log('🚫 Solicitud rechazada #' + booking.reservationId + ' (' + booking.roomName + ').');
      if (!dryRun) {
        processedStore[msgId] = Date.now();
        storeChanged = true;
        if (label) thread.addLabel(label);
      }
      continue;
    }

    if (booking.status === 'approved') {
      if (!booking.startDate || !booking.endDate) {
        Logger.log('⚠️ No se pudo parsear fecha/hora del correo #' + booking.reservationId);
        continue;
      }

      const existing = buscarEventoPorReservaId_(calendar, booking.startDate, booking.reservationId);
      if (existing) {
        Logger.log('ℹ️ Ya existe evento para reserva #' + booking.reservationId + ': ' + existing.getTitle());
        if (!dryRun) {
          processedStore[msgId] = Date.now();
          storeChanged = true;
          if (label) thread.addLabel(label);
        }
        continue;
      }

      const bandSuffix = CONFIG.BAND_NAME ? ' (' + CONFIG.BAND_NAME + ')' : '';
      const title = 'Ensayo - ' + booking.roomName + bandSuffix;
      const description = construirDescripcion_(booking);

      if (dryRun) {
        Logger.log(
          '🧪 [DRY-RUN] Crearía evento: "' +
            title +
            '" | ' +
            booking.startDate.toString() +
            ' -> ' +
            booking.endDate.toString() +
            ' | Invitados: ' +
            (CONFIG.BAND_ATTENDEES.join(', ') || 'ninguno')
        );
      } else {
        const options = {
          location: CONFIG.LOCATION,
          description: description,
          sendInvites: CONFIG.SEND_INVITES,
        };
        if (CONFIG.BAND_ATTENDEES.length > 0) {
          options.guests = CONFIG.BAND_ATTENDEES.join(',');
        }

        const event = calendar.createEvent(title, booking.startDate, booking.endDate, options);
        event.addPopupReminder(60);
        event.addPopupReminder(1440);
        if (booking.reservationId) {
          event.setTag('bonzoReservationId', String(booking.reservationId));
        }
        Logger.log('✅ Evento creado: "' + title + '" (Reserva #' + booking.reservationId + ')');
        processedStore[msgId] = Date.now();
        storeChanged = true;
        if (label) thread.addLabel(label);
      }
      continue;
    }

    if (booking.status === 'cancelled') {
      if (booking.startDate && booking.reservationId) {
        const existing = buscarEventoPorReservaId_(calendar, booking.startDate, booking.reservationId);
        if (existing) {
          if (dryRun) {
            Logger.log(
              '🧪 [DRY-RUN] Cancelaría evento (' +
                CONFIG.CANCELLED_EVENT_ACTION +
                '): "' +
                existing.getTitle() +
                '"'
            );
          } else if (CONFIG.CANCELLED_EVENT_ACTION === 'delete') {
            existing.deleteEvent();
            Logger.log('🗑️ Evento eliminado por cancelación de Bonzo (#' + booking.reservationId + ')');
          } else {
            const currentTitle = existing.getTitle();
            if (currentTitle.indexOf('[CANCELADO]') !== 0) {
              existing.setTitle('[CANCELADO] ' + currentTitle);
            }
            Logger.log('⚠️ Evento marcado como [CANCELADO]: #' + booking.reservationId);
          }
        }
      }
      if (!dryRun) {
        processedStore[msgId] = Date.now();
        storeChanged = true;
        if (label) thread.addLabel(label);
      }
    }
  }

  if (!dryRun && storeChanged) {
    guardarMensajesProcesados_(processedStore);
  }
}

function cargarMensajesProcesados_() {
  const raw = PropertiesService.getUserProperties().getProperty('BONZO_PROCESSED_MSG_IDS');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    return {};
  }
}

function guardarMensajesProcesados_(store) {
  // Retener últimos 90 días para mantener ligero PropertiesService
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const pruned = {};
  Object.keys(store).forEach((id) => {
    if (store[id] >= cutoff) {
      pruned[id] = store[id];
    }
  });
  PropertiesService.getUserProperties().setProperty(
    'BONZO_PROCESSED_MSG_IDS',
    JSON.stringify(pruned)
  );
}

/**
 * Parsea el HTML real de los correos de Bonzo (Pinpoint Booking System / DOPBSP).
 */
function parsearCorreoBonzo_(subject, htmlBody) {
  const status = clasificarEstado_(subject, htmlBody);
  const fields = extraerCamposTabla_(htmlBody);

  const reservationId = fields['ID de Reserva'] || '';
  const roomId = fields['ID de Sala'] || '';
  const roomName = fields['Sala'] || 'Sala Bonzo';
  const rawDate = fields['Día reservado'] || fields['Dia reservado'] || '';
  const startTime = fields['De (hora)'] || '';
  const endTime = fields['A (hora)'] || '';
  const price = fields['Precio'] || '';
  const total = fields['Total'] || price;
  const discount = fields['Descuento total'] || '';
  const paymentMethod = fields['Forma de Pago'] || '';
  const fullName = ((fields['Nombre'] || '') + ' ' + (fields['Apellidos'] || '')).trim();
  const rawNotes = fields['Mensaje (Backline, Notas..)'] || '';
  const notes = /form field was not completed/i.test(rawNotes) ? '' : rawNotes;

  const dates = parsearRangoFechaHora_(rawDate, startTime, endTime);

  return {
    status: status,
    reservationId: reservationId,
    roomId: roomId,
    roomName: roomName,
    rawDate: rawDate,
    startTime: startTime,
    endTime: endTime,
    startDate: dates ? dates.start : null,
    endDate: dates ? dates.end : null,
    price: price,
    discount: discount,
    total: total,
    paymentMethod: paymentMethod,
    fullName: fullName,
    notes: notes,
  };
}

function clasificarEstado_(subject, body) {
  const sample = (subject + '\n' + body.slice(0, 400))
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (sample.indexOf('ha sido aprobada') !== -1 || sample.indexOf('reserva confirmada') !== -1) {
    return 'approved';
  }
  if (sample.indexOf('ha sido cancelada') !== -1) return 'cancelled';
  if (sample.indexOf('ha sido rechazada') !== -1) return 'rejected';
  if (sample.indexOf('ha sido enviada') !== -1 || sample.indexOf('espera confirmacion') !== -1) {
    return 'pending';
  }
  return 'unknown';
}

function extraerCamposTabla_(html) {
  const fields = {};
  const regex = /<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const key = limpiarHtml_(match[1]);
    const val = limpiarHtml_(match[2]);
    if (key) {
      fields[key] = val;
    }
  }
  return fields;
}

function limpiarHtml_(str) {
  return String(str || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#8364;|&euro;/g, '€')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#9632;/g, '■')
    .replace(/\s+/g, ' ')
    .trim();
}

function parsearRangoFechaHora_(rawDate, startHHMM, endHHMM) {
  if (!rawDate || !startHHMM || !endHHMM) return null;

  const normalized = rawDate
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  const dateMatch = normalized.match(/^(\d{1,2})\s+(?:de\s+)?([a-z]+)\s+(?:de\s+)?(\d{4})$/);
  if (!dateMatch) return null;

  const day = Number(dateMatch[1]);
  const monthIdx = SPANISH_MONTHS[dateMatch[2]];
  const year = Number(dateMatch[3]);
  if (monthIdx === undefined) return null;

  const sParts = startHHMM.split(':').map(Number);
  const eParts = endHHMM.split(':').map(Number);
  if (sParts.length !== 2 || eParts.length !== 2) return null;

  // Apps Script usa la zona horaria del proyecto (configúrala en Europe/Madrid en Configuración del proyecto)
  const start = new Date(year, monthIdx, day, sParts[0], sParts[1], 0);
  const end =
    eParts[0] === 24 && eParts[1] === 0
      ? new Date(year, monthIdx, day + 1, 0, 0, 0)
      : new Date(year, monthIdx, day, eParts[0], eParts[1], 0);

  return { start: start, end: end };
}

function buscarEventoPorReservaId_(calendar, refDate, reservationId) {
  if (!reservationId) return null;
  const dayStart = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 0, 0, 0);
  const dayEnd = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() + 1, 23, 59, 59);
  const events = calendar.getEvents(dayStart, dayEnd);

  for (const ev of events) {
    if (
      ev.getTag('bonzoReservationId') === String(reservationId) ||
      (ev.getDescription() || '').indexOf('ID de Reserva: #' + reservationId) !== -1
    ) {
      return ev;
    }
  }
  return null;
}

function construirDescripcion_(booking) {
  const lines = [
    'Reserva confirmada en Bonzo Locales de Ensayo',
    '',
    '• Sala: ' + booking.roomName,
    '• ID de Reserva: #' + (booking.reservationId || 'N/A'),
    '• Fecha: ' + booking.rawDate,
    '• Horario: ' + booking.startTime + ' - ' + booking.endTime,
  ];
  if (booking.total) {
    lines.push(
      '• Importe total: ' +
        booking.total +
        (booking.discount ? ' (Descuento: ' + booking.discount + ')' : '')
    );
  }
  if (booking.paymentMethod) {
    lines.push('• Forma de pago: ' + booking.paymentMethod);
  }
  if (booking.fullName) {
    lines.push('• Reservado a nombre de: ' + booking.fullName);
  }
  if (booking.notes) {
    lines.push('• Notas / Backline: ' + booking.notes);
  }
  lines.push('', 'Teléfono del local: ' + CONFIG.PHONE, 'Web: ' + CONFIG.WEBSITE);
  return lines.join('\n');
}

function getOrCreateLabel_(labelName) {
  let label = GmailApp.getUserLabelByName(labelName);
  if (!label) {
    label = GmailApp.createLabel(labelName);
  }
  return label;
}
