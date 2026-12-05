#!/usr/bin/env node
import 'dotenv/config';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { bookRehearsalRoom } from './book-room.mjs';
import { syncBonzoEmailsOnce, watchForConfirmation } from './sync-gmail-calendar.mjs';

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (['dry-run', 'headed', 'watch', 'once', 'help'].includes(key)) {
      flags[key] = true;
    } else if (rest[i + 1] && !rest[i + 1].startsWith('--')) {
      flags[key] = rest[++i];
    }
  }
  return { command, flags };
}

async function promptMissingBookingParams(flags) {
  if (flags.date && flags.start && flags.end) {
    return flags;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n📅 Introduce los datos del ensayo en Bonzo Locales de Ensayo:');
    const date = flags.date || (await rl.question('  • Día del ensayo (YYYY-MM-DD): ')).trim();
    const start = flags.start || (await rl.question('  • Hora de inicio (HH:00, ej. 19:00): ')).trim();
    const end = flags.end || (await rl.question('  • Hora de fin (HH:00, ej. 21:00): ')).trim();
    const room =
      flags.room !== undefined
        ? flags.room
        : (await rl.question('  • Sala preferida (1-9 o nombre, ENTER para cualquiera disponible): ')).trim();
    const notes =
      flags.notes !== undefined
        ? flags.notes
        : (await rl.question('  • Notas / Backline (opcional, ENTER para omitir): ')).trim();

    return { ...flags, date, start, end, room: room || undefined, notes: notes || undefined };
  } finally {
    rl.close();
  }
}

function printHelp() {
  console.log(`
Bonzo Locales de Ensayo — CLI de Automatización

Comandos:
  bonzo book            Reserva una sala en bonzolocalesdeensayo.com (pide datos si faltan flags)
  bonzo sync            Revisa Gmail y crea eventos en Google Calendar para reservas aprobadas
  bonzo book-and-watch  Reserva en la web y queda esperando la aprobación en Gmail para crear el evento

Ejemplos:
  node src/cli.mjs book --date 2026-12-18 --start 19:00 --end 21:00 --room 2 --dry-run
  node src/cli.mjs book --date 2026-12-18 --start 19:00 --end 21:00 --headed
  node src/cli.mjs sync --once
  node src/cli.mjs book-and-watch --date 2026-12-18 --start 19:00 --end 21:00 --band "Mi Banda" --attendees "a@x.com,b@x.com"
`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (command === 'book') {
    const params = await promptMissingBookingParams(flags);
    await bookRehearsalRoom({
      date: params.date,
      start: params.start,
      end: params.end,
      room: params.room,
      notes: params.notes,
      dryRun: params['dry-run'],
      headed: params.headed,
    });
    return;
  }

  if (command === 'sync') {
    const opts = {
      dryRun: flags['dry-run'],
      bandName: flags.band,
      attendees: flags.attendees
        ? flags.attendees.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      sendUpdates: flags['send-updates'],
      targetDate: flags.date,
    };
    const res = flags.watch ? await watchForConfirmation(opts) : await syncBonzoEmailsOnce(opts);
    console.log('\n✅ Sincronización completada:', JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'book-and-watch') {
    const params = await promptMissingBookingParams(flags);
    let bookingRes = null;
    try {
      bookingRes = await bookRehearsalRoom({
        date: params.date,
        start: params.start,
        end: params.end,
        room: params.room,
        notes: params.notes,
        dryRun: params['dry-run'],
        headed: params.headed,
      });
    } catch (err) {
      if (err.code === 'NO_PREFERRED_ROOM_AVAILABLE') {
        console.warn(`\n⚠️  ${err.message}`);
        console.log(
          '\n👀 No se ha reservado ninguna sala automáticamente. ' +
            'Quedo pendiente en Gmail para crear la convocatoria en Google Calendar en cuanto llegue la confirmación de tu reserva manual...'
        );
      } else {
        throw err;
      }
    }

    if (bookingRes?.status === 'dry_run_ready') {
      console.log('ℹ️  En modo --dry-run no se inicia la monitorización de Gmail.');
      return;
    }

    await watchForConfirmation({
      targetDate: params.date,
      bandName: params.band,
      attendees: params.attendees
        ? params.attendees.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      sendUpdates: params['send-updates'],
    });
    return;
  }

  console.error(`Comando desconocido: "${command}"`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`\n❌ ${err.message}`);
  process.exit(1);
});
