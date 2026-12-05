#!/usr/bin/env node
import 'dotenv/config';
import { google } from 'googleapis';
import { getGoogleAuthClient } from './google-auth.mjs';
import { buildCalendarEventResource, parseBonzoEmail } from './email-parser.mjs';

/**
 * Decodifica el cuerpo HTML (o texto plano como fallback) de un mensaje de Gmail API.
 */
function extractGmailBody(payload) {
  if (!payload) return '';

  const decodeBase64Url = (data) =>
    Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }

  const parts = payload.parts || [];
  const htmlPart = parts.find((p) => p.mimeType === 'text/html' && p.body?.data);
  if (htmlPart) return decodeBase64Url(htmlPart.body.data);

  const plainPart = parts.find((p) => p.mimeType === 'text/plain' && p.body?.data);
  if (plainPart) return decodeBase64Url(plainPart.body.data);

  for (const part of parts) {
    const nested = extractGmailBody(part);
    if (nested) return nested;
  }

  return '';
}

/**
 * Obtiene o crea la etiqueta de Gmail usada para marcar mensajes ya sincronizados.
 */
async function ensureGmailLabel(gmail, labelName) {
  const { data } = await gmail.users.labels.list({ userId: 'me' });
  const existing = (data.labels || []).find((l) => l.name === labelName);
  if (existing) return existing.id;

  const created = await gmail.users.labels.create({
    userId: 'me',
    requestBody: {
      name: labelName,
      labelListVisibility: 'labelShow',
      messageListVisibility: 'show',
    },
  });
  return created.data.id;
}

/**
 * Busca un evento ya existente en Google Calendar por su `bonzoReservationId` (idempotencia).
 */
async function findExistingCalendarEvent(calendar, calendarId, reservationId) {
  if (!reservationId) return null;
  const { data } = await calendar.events.list({
    calendarId,
    privateExtendedProperty: `bonzoReservationId=${reservationId}`,
    showDeleted: false,
    maxResults: 5,
  });
  return data.items?.[0] || null;
}

/**
 * Ejecuta una pasada de sincronización: lee correos nuevos de Bonzo en Gmail
 * y crea/actualiza los eventos confirmados en Google Calendar.
 *
 * @param {{
 *   dryRun?: boolean,
 *   sinceDays?: number,
 *   bandName?: string,
 *   attendees?: string[],
 *   sendUpdates?: 'all'|'externalOnly'|'none',
 *   targetDate?: string,
 * }} options
 */
export async function syncBonzoEmailsOnce(options = {}) {
  const auth = await getGoogleAuthClient();
  const gmail = google.gmail({ version: 'v1', auth });
  const calendar = google.calendar({ version: 'v3', auth });

  const calendarId = process.env.GOOGLE_CALENDAR_ID || 'primary';
  const timeZone = process.env.GOOGLE_TIMEZONE || 'Europe/Madrid';
  const processedLabelName = process.env.GMAIL_PROCESSED_LABEL || 'Bonzo/Procesado';
  const bandName = options.bandName ?? process.env.BAND_NAME ?? '';
  const attendees =
    options.attendees ??
    (process.env.BAND_ATTENDEES || '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
  const sendUpdates = options.sendUpdates || process.env.CALENDAR_SEND_UPDATES || 'none';
  const cancelledAction = process.env.CANCELLED_EVENT_ACTION || 'cancel';
  const sinceDays = options.sinceDays || 30;
  const dryRun = Boolean(options.dryRun);

  const labelId = dryRun ? null : await ensureGmailLabel(gmail, processedLabelName);
  // Buscamos sin -label para que la agrupación de hilos con asuntos idénticos
  // no oculte mensajes nuevos; filtramos por labelId a nivel de mensaje individual.
  const query = `from:info@bonzolocalesdeensayo.com newer_than:${sinceDays}d`;

  const listRes = await gmail.users.messages.list({
    userId: 'me',
    q: query,
    maxResults: 50,
  });

  const messages = listRes.data.messages || [];
  if (messages.length === 0) {
    return { processed: 0, created: [], cancelled: [], pending: [] };
  }

  // Procesar de más antiguo a más reciente para respetar orden cronológico (aprobada -> cancelada)
  const orderedMessages = [...messages].reverse();
  const summary = { processed: 0, created: [], cancelled: [], pending: [] };

  for (const item of orderedMessages) {
    const full = await gmail.users.messages.get({
      userId: 'me',
      id: item.id,
      format: 'full',
    });

    if (labelId && (full.data.labelIds || []).includes(labelId)) {
      continue;
    }

    const headers = full.data.payload?.headers || [];
    const getHeader = (name) =>
      headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

    const subject = getHeader('Subject');
    const from = getHeader('From');
    const dateHeader = getHeader('Date');
    const body = extractGmailBody(full.data.payload);

    const booking = parseBonzoEmail({
      messageId: item.id,
      subject,
      from,
      dateHeader,
      body,
    });

    if (options.targetDate && booking.dateIso !== options.targetDate) {
      continue;
    }

    if (booking.status === 'pending') {
      console.log(
        `⏳ Reserva #${booking.reservationId} (${booking.roomName}, ${booking.dateIso} ${booking.startTime}-${booking.endTime}) sigue pendiente de aprobación.`
      );
      summary.pending.push(booking);
      continue;
    }

    if (booking.status === 'rejected') {
      console.log(
        `🚫 Reserva #${booking.reservationId} (${booking.roomName}) fue rechazada. Marcando correo como procesado.`
      );
      if (!dryRun && labelId) {
        await gmail.users.messages.modify({
          userId: 'me',
          id: item.id,
          requestBody: { addLabelIds: [labelId] },
        });
      }
      summary.processed++;
      continue;
    }

    if (booking.status === 'approved') {
      const existing = await findExistingCalendarEvent(calendar, calendarId, booking.reservationId);
      if (existing) {
        console.log(
          `ℹ️  Reserva #${booking.reservationId} ya existía en Google Calendar (${existing.htmlLink}).`
        );
      } else {
        const eventResource = buildCalendarEventResource(booking, {
          bandName,
          attendees,
          timeZone,
        });

        if (dryRun) {
          console.log(
            `🧪 [DRY-RUN] Crearía evento: "${eventResource.summary}" el ${booking.dateIso} (${booking.startTime}-${booking.endTime})`
          );
          summary.created.push({ reservationId: booking.reservationId, dryRun: true, eventResource });
        } else {
          const created = await calendar.events.insert({
            calendarId,
            sendUpdates,
            requestBody: eventResource,
          });
          console.log(
            `✅ Evento creado en Google Calendar: "${created.data.summary}" → ${created.data.htmlLink}`
          );
          summary.created.push({
            reservationId: booking.reservationId,
            eventId: created.data.id,
            htmlLink: created.data.htmlLink,
            summary: created.data.summary,
          });
        }
      }

      if (!dryRun && labelId) {
        await gmail.users.messages.modify({
          userId: 'me',
          id: item.id,
          requestBody: { addLabelIds: [labelId] },
        });
      }
      summary.processed++;
      continue;
    }

    if (booking.status === 'cancelled') {
      const existing = await findExistingCalendarEvent(calendar, calendarId, booking.reservationId);
      if (existing) {
        if (dryRun) {
          console.log(
            `🧪 [DRY-RUN] Gestionaría cancelación (${cancelledAction}) del evento "${existing.summary}" (#${booking.reservationId})`
          );
        } else if (cancelledAction === 'delete') {
          await calendar.events.delete({
            calendarId,
            eventId: existing.id,
            sendUpdates,
          });
          console.log(`🗑️  Evento eliminado por cancelación de Bonzo (#${booking.reservationId}).`);
        } else {
          const newTitle = existing.summary.startsWith('[CANCELADO]')
            ? existing.summary
            : `[CANCELADO] ${existing.summary}`;
          await calendar.events.patch({
            calendarId,
            eventId: existing.id,
            sendUpdates,
            requestBody: { summary: newTitle },
          });
          console.log(`⚠️  Evento marcado como cancelado: "${newTitle}".`);
        }
        summary.cancelled.push({ reservationId: booking.reservationId, eventId: existing.id });
      }

      if (!dryRun && labelId) {
        await gmail.users.messages.modify({
          userId: 'me',
          id: item.id,
          requestBody: { addLabelIds: [labelId] },
        });
      }
      summary.processed++;
    }
  }

  return summary;
}

/**
 * Monitoriza Gmail periódicamente hasta que se detecte al menos una confirmación aprobada
 * o se agote el timeout configurado.
 */
export async function watchForConfirmation(options = {}) {
  const intervalSec = Number(options.intervalSeconds || process.env.GMAIL_POLL_INTERVAL_SECONDS || 120);
  const timeoutMin = Number(options.timeoutMinutes || process.env.GMAIL_WATCH_TIMEOUT_MINUTES || 240);
  const deadline = Date.now() + timeoutMin * 60 * 1000;

  console.log(
    `👀 Monitorizando Gmail cada ${intervalSec}s (máximo ${timeoutMin} min) esperando confirmación aprobada de Bonzo...`
  );

  while (Date.now() < deadline) {
    const result = await syncBonzoEmailsOnce(options);
    if (result.created.length > 0) {
      return result;
    }

    const remainingMin = Math.max(0, Math.round((deadline - Date.now()) / 60000));
    console.log(
      `   Sin confirmación aprobada todavía (${new Date().toLocaleTimeString('es-ES')}). ` +
        `Próxima comprobación en ${intervalSec}s (restan ~${remainingMin} min)...`
    );
    await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000));
  }

  throw new Error(
    `Tiempo de espera agotado (${timeoutMin} min) sin recibir el correo "ha sido aprobada." de Bonzo. ` +
      `Recuerda que si usas Google Apps Script, el evento se creará automáticamente en cuanto Bonzo apruebe la reserva.`
  );
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (['once', 'watch', 'dry-run', 'help'].includes(key)) {
      args[key] = true;
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      args[key] = argv[++i];
    }
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
Uso:
  node src/sync-gmail-calendar.mjs [--once | --watch] [opciones]

Opciones:
  --once               Comprueba Gmail una sola vez y sincroniza confirmaciones pendientes (por defecto)
  --watch              Permanece esperando en bucle hasta detectar una reserva aprobada
  --date YYYY-MM-DD    Filtrar solo reservas de un día concreto
  --band "Nombre"      Nombre de la banda para el título del evento
  --attendees "a,b"    Correos de invitados separados por comas
  --send-updates mode  "all" o "none" (por defecto: según .env)
  --since-days N       Ventana de búsqueda en Gmail (por defecto: 30)
  --dry-run            Simula sin crear eventos ni etiquetar correos
`);
    process.exit(0);
  }

  const opts = {
    dryRun: args['dry-run'],
    sinceDays: args['since-days'] ? Number(args['since-days']) : 30,
    bandName: args.band,
    attendees: args.attendees
      ? args.attendees.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined,
    sendUpdates: args['send-updates'],
    targetDate: args.date,
  };

  const runner = args.watch ? watchForConfirmation(opts) : syncBonzoEmailsOnce(opts);
  runner
    .then((res) => {
      console.log('\nResumen de sincronización:\n' + JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error(`\n❌ Error en sincronización: ${err.message}`);
      process.exit(1);
    });
}
