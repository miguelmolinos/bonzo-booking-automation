#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';
import { BONZO_LOCATION, getCandidateRooms } from '../config/rooms.mjs';

const SPANISH_MONTH_NAMES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

/**
 * Valida los parámetros de fecha y franja horaria.
 * @param {{ date: string, start: string, end: string }} params
 */
export function validateBookingParams({ date, start, end }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    throw new Error(`Fecha inválida "${date}". Usa formato YYYY-MM-DD (ej. 2026-12-15).`);
  }

  const [year, month, day] = date.split('-').map(Number);
  const parsedDate = new Date(Date.UTC(year, month - 1, day));
  if (
    parsedDate.getUTCFullYear() !== year ||
    parsedDate.getUTCMonth() + 1 !== month ||
    parsedDate.getUTCDate() !== day
  ) {
    throw new Error(`La fecha "${date}" no existe en el calendario.`);
  }

  const timePattern = /^(\d{2}):(\d{2})$/;
  const startMatch = (start || '').match(timePattern);
  const endMatch = (end || '').match(timePattern);

  if (!startMatch || !endMatch) {
    throw new Error(
      `Franja horaria inválida ("${start}" - "${end}"). Usa formato HH:MM (ej. 19:00 y 21:00).`
    );
  }

  const startMinutes = Number(startMatch[1]) * 60 + Number(startMatch[2]);
  const endMinutes = Number(endMatch[1]) * 60 + Number(endMatch[2]);

  if (startMinutes < 10 * 60 || endMinutes > 24 * 60) {
    throw new Error(
      `Bonzo Locales de Ensayo admite reservas entre las 10:00 y las 24:00 (recibido: ${start} - ${end}).`
    );
  }
  if (endMinutes <= startMinutes) {
    throw new Error(`La hora de fin (${end}) debe ser posterior a la hora de inicio (${start}).`);
  }
  if (Number(startMatch[2]) !== 0 || Number(endMatch[2]) !== 0) {
    throw new Error(
      `Las franjas de Bonzo van en bloques de horas en punto (ej. 19:00 a 21:00). Recibido: ${start} - ${end}.`
    );
  }

  return { year, month, day, durationHours: (endMinutes - startMinutes) / 60 };
}

/**
 * Parsea cabecera de mes de DOPBSP (p.ej. "Diciembre 2026") a { year, month (1..12) }.
 * @param {string} headerText
 */
function parseDopbspMonthHeader(headerText) {
  const normalized = headerText
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  const match = normalized.match(/^([a-z]+)\s+(\d{4})$/);
  if (!match) return null;

  const monthIdx = SPANISH_MONTH_NAMES.indexOf(match[1]);
  if (monthIdx === -1) return null;

  return { month: monthIdx + 1, year: Number(match[2]) };
}

/**
 * Comprueba si existe algún widget de CAPTCHA / verificación anti-bot visible dentro del modal o página.
 * Nunca intenta resolver ni evadir CAPTCHAs.
 */
async function detectCaptchaWidget(page) {
  const captchaSelectors = [
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha"]',
    'iframe[src*="turnstile"]',
    '.g-recaptcha',
    '.h-captcha',
    '[data-sitekey]',
  ];

  for (const sel of captchaSelectors) {
    const count = await page.locator(sel).count();
    if (count > 0) {
      return sel;
    }
  }
  return null;
}

/**
 * Navega el calendario DOPBSP hasta el mes y año objetivo.
 */
async function navigateToMonth(modal, targetYear, targetMonth) {
  for (let step = 0; step < 24; step++) {
    const headerLocator = modal.locator('.DOPBSPCalendar-navigation .dopbsp-month-year').first();
    await headerLocator.waitFor({ state: 'visible', timeout: 10000 });
    const headerText = (await headerLocator.innerText()).trim();
    const current = parseDopbspMonthHeader(headerText);

    if (!current) {
      throw new Error(`No se pudo interpretar el encabezado de mes del calendario: "${headerText}"`);
    }

    const diff = (targetYear - current.year) * 12 + (targetMonth - current.month);
    if (diff === 0) return;

    const btnSelector = diff > 0 ? 'a.dopbsp-next-btn' : 'a.dopbsp-previous-btn';
    const navBtn = modal.locator(`.DOPBSPCalendar-navigation ${btnSelector}`).first();
    if ((await navBtn.count()) === 0) {
      throw new Error(
        `No se encontró el botón de navegación (${btnSelector}) para llegar a ${targetMonth}/${targetYear}.`
      );
    }

    await navBtn.click();
    await modal.page().waitForTimeout(450);
  }

  throw new Error(`No se alcanzó el mes ${targetMonth}/${targetYear} tras 24 intentos.`);
}

/**
 * Selecciona una hora en los selects de DOPBSP (gestionando tanto el <select> nativo como el wrapper .DOPSelect).
 */
async function selectDopbspHour(modal, calId, type, targetHour) {
  const selectId =
    type === 'start'
      ? `#DOPBSPCalendar-start-hour${calId}`
      : `#DOPBSPCalendar-end-hour${calId}`;
  const selectLoc = modal.locator(selectId);

  if ((await selectLoc.count()) === 0) {
    throw new Error(`No se encontró el selector de hora ${selectId}.`);
  }

  // Leer opciones disponibles del <select> subyacente
  const options = await selectLoc.evaluate((el) =>
    Array.from(el.options).map((opt) => ({
      value: opt.value,
      text: (opt.textContent || '').trim(),
      disabled: opt.disabled,
    }))
  );

  const match = options.find(
    (opt) => !opt.disabled && (opt.value === targetHour || opt.text.startsWith(targetHour))
  );
  if (!match) {
    return {
      ok: false,
      available: options.filter((o) => !o.disabled && o.value).map((o) => o.value),
    };
  }

  // Intentar primero el componente visual DOPSelect si existe
  const dopSelectOption = modal
    .locator(`#DOPSelect-DOPBSPCalendar-${type}-hour${calId} li[id$="-${match.value.replace(':', '\\:')}"]`)
    .first();
  const dopSelectHeader = modal
    .locator(`#DOPSelect-DOPBSPCalendar-${type}-hour${calId} .dopselect-select`)
    .first();

  if ((await dopSelectHeader.count()) > 0 && (await dopSelectHeader.isVisible())) {
    await dopSelectHeader.click();
    if ((await dopSelectOption.count()) > 0) {
      await dopSelectOption.click();
    } else {
      const liByText = modal
        .locator(`#DOPSelect-DOPBSPCalendar-${type}-hour${calId} ul li`)
        .filter({ hasText: targetHour })
        .first();
      if ((await liByText.count()) > 0) {
        await liByText.click();
      }
    }
  } else {
    await selectLoc.selectOption(match.value);
  }

  // Asegurar sincronización del valor y evento change en el <select> nativo
  await selectLoc.evaluate((el, val) => {
    if (el.value !== val) {
      el.value = val;
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, match.value);

  await modal.page().waitForTimeout(450);
  return { ok: true, selected: match.value };
}

/**
 * Ejecuta la automatización completa de reserva en bonzolocalesdeensayo.com con Playwright.
 *
 * @param {{
 *   date: string,
 *   start: string,
 *   end: string,
 *   room?: string|number,
 *   notes?: string,
 *   dryRun?: boolean,
 *   headed?: boolean,
 *   keepOpen?: boolean,
 *   customer?: { firstName?: string, lastName?: string, email?: string, phone?: string },
 *   screenshotsDir?: string,
 * }} options
 */
export async function bookRehearsalRoom(options) {
  const { year, month, day, durationHours } = validateBookingParams(options);

  const customer = {
    firstName: (options.customer?.firstName || process.env.BONZO_FIRST_NAME || '').trim(),
    lastName: (options.customer?.lastName || process.env.BONZO_LAST_NAME || '').trim(),
    email: (options.customer?.email || process.env.BONZO_EMAIL || '').trim(),
    phone: (options.customer?.phone || process.env.BONZO_PHONE || '').trim(),
  };

  const missingFields = Object.entries(customer)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missingFields.length > 0) {
    throw new Error(
      `Faltan datos personales obligatorios (${missingFields.join(', ')}). ` +
        `Configura BONZO_FIRST_NAME, BONZO_LAST_NAME, BONZO_EMAIL y BONZO_PHONE en .env o en GitHub Secrets.`
    );
  }

  const baseUrl = process.env.BONZO_BASE_URL || BONZO_LOCATION.website;
  const screenshotsDir = path.resolve(
    options.screenshotsDir || process.env.BONZO_SCREENSHOTS_DIR || './screenshots'
  );
  await fs.mkdir(screenshotsDir, { recursive: true });

  const candidateRooms = getCandidateRooms(options.room, process.env.BONZO_ROOM_PRIORITY);
  const dryRun = Boolean(options.dryRun);
  const headed = Boolean(options.headed);

  console.log(`\n🎸 Bonzo Locales de Ensayo — Reserva automática`);
  console.log(`   • Fecha:       ${options.date}`);
  console.log(`   • Franja:      ${options.start} - ${options.end} (${durationHours}h)`);
  console.log(`   • Candidatas:  ${candidateRooms.map((r) => r.shortName).join(' → ')}`);
  console.log(`   • Solicitante: ${customer.firstName} ${customer.lastName} <${customer.email}> (${customer.phone})`);
  console.log(`   • Modo:        ${dryRun ? 'DRY-RUN (NO envía la reserva)' : 'PRODUCCIÓN (envía la solicitud)'}\n`);

  const browser = await chromium.launch({
    headless: !headed,
    slowMo: headed ? 80 : 0,
  });

  const context = await browser.newContext({
    locale: 'es-ES',
    timezoneId: 'Europe/Madrid',
    viewport: { width: 1366, height: 900 },
  });
  const page = await context.newPage();

  const triedRooms = [];

  try {
    console.log(`🌐 Abriendo ${baseUrl}...`);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

    // 1. Aceptar aviso de cookies si está visible
    const acceptCookiesBtn = page.locator('a:has-text("ACEPTAR"), button:has-text("ACEPTAR")').first();
    if ((await acceptCookiesBtn.count()) > 0 && (await acceptCookiesBtn.isVisible())) {
      await acceptCookiesBtn.click().catch(() => {});
    }

    // 2. Probar cada sala candidata en orden hasta encontrar disponibilidad real
    for (const room of candidateRooms) {
      console.log(`🔎 Comprobando disponibilidad en ${room.name}...`);

      const trigger = page.locator(`span.eModal-${room.modalIndex}`).first();
      if ((await trigger.count()) === 0) {
        triedRooms.push({ room: room.shortName, reason: `Botón span.eModal-${room.modalIndex} no encontrado` });
        continue;
      }

      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();

      const modal = page.locator(`#eModal-${room.modalIndex}`);
      await modal.waitFor({ state: 'visible', timeout: 15000 });

      // Detectar dinámicamente el ID interno del calendario DOPBSP dentro del modal
      const wrapper = modal.locator('.DOPBSPCalendar-wrapper').first();
      await wrapper.waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForFunction(
        (selector) => {
          const el = document.querySelector(selector);
          return el && el.classList.contains('dopbsp-initialized');
        },
        `#eModal-${room.modalIndex} .DOPBSPCalendar-wrapper`,
        { timeout: 15000 }
      );

      const wrapperId = await wrapper.getAttribute('id');
      const calIdMatch = (wrapperId || '').match(/DOPBSPCalendar(\d+)/);
      const calId = calIdMatch ? calIdMatch[1] : String(room.knownCalendarId || '');
      if (!calId) {
        throw new Error(`No se pudo determinar el ID de calendario DOPBSP para ${room.name}.`);
      }

      // Navegar al mes objetivo
      await navigateToMonth(modal, year, month);

      // Localizar celda del día objetivo dentro del mes activo
      let dayCell = modal.locator(`#DOPBSPCalendar-day-${calId}_${options.date}`).first();
      if ((await dayCell.count()) === 0) {
        // Fallback por clase/texto de día dentro del mes actual (excluyendo días del mes anterior/siguiente)
        dayCell = modal
          .locator(`#DOPBSPCalendar-month-${calId}-1 .DOPBSPCalendar-day:not(.dopbsp-past-day):not(.dopbsp-last-month):not(.dopbsp-next-month)`)
          .filter({ has: page.locator(`.dopbsp-day`, { hasText: new RegExp(`^${day}$`) }) })
          .first();
      }

      if ((await dayCell.count()) === 0) {
        triedRooms.push({ room: room.shortName, reason: `Día ${options.date} no visible en el calendario` });
        await closeModal(modal);
        continue;
      }

      const dayClasses = (await dayCell.getAttribute('class')) || '';
      if (!dayClasses.includes('dopbsp-available')) {
        triedRooms.push({ room: room.shortName, reason: `Día ${options.date} sin disponibilidad` });
        await closeModal(modal);
        continue;
      }

      // Seleccionar el día
      await dayCell.click();
      await page.waitForTimeout(600);

      // Comprobar y seleccionar hora de inicio
      const startRes = await selectDopbspHour(modal, calId, 'start', options.start);
      if (!startRes.ok) {
        triedRooms.push({
          room: room.shortName,
          reason: `Hora inicio ${options.start} no disponible (disponibles: ${startRes.available.join(', ') || 'ninguna'})`,
        });
        await closeModal(modal);
        continue;
      }

      // Comprobar y seleccionar hora de fin
      const endRes = await selectDopbspHour(modal, calId, 'end', options.end);
      if (!endRes.ok) {
        triedRooms.push({
          room: room.shortName,
          reason: `Franja exacta ${options.start}-${options.end} no disponible (fines válidos desde ${options.start}: ${endRes.available.join(', ') || 'ninguno'})`,
        });
        await closeModal(modal);
        continue;
      }

      // Doble verificación: confirmar que el calendario mantiene exactamente la franja solicitada (ni parcial ni alternativa)
      const [actualStart, actualEnd] = await Promise.all([
        modal.locator(`#DOPBSPCalendar-start-hour${calId}`).inputValue(),
        modal.locator(`#DOPBSPCalendar-end-hour${calId}`).inputValue(),
      ]);
      if (actualStart !== options.start || actualEnd !== options.end) {
        triedRooms.push({
          room: room.shortName,
          reason: `El calendario no aceptó la franja exacta ${options.start}-${options.end} (quedó ${actualStart || 'vacío'}-${actualEnd || 'vacío'})`,
        });
        await closeModal(modal);
        continue;
      }

      console.log(`✅ Franja exacta ${options.start} - ${options.end} disponible en ${room.name} (Calendario #${calId})`);

      // 3. Rellenar formulario DOPBSP ("Datos de Reserva")
      const fields = [
        { selector: `#DOPBSPCalendar-form-field${calId}_1`, label: 'Nombre', value: customer.firstName },
        { selector: `#DOPBSPCalendar-form-field${calId}_2`, label: 'Apellidos', value: customer.lastName },
        { selector: `#DOPBSPCalendar-form-field${calId}_3`, label: 'Email', value: customer.email },
        { selector: `#DOPBSPCalendar-form-field${calId}_4`, label: 'Móvil', value: customer.phone },
      ];

      for (const field of fields) {
        const inputEl = modal.locator(field.selector);
        if ((await inputEl.count()) === 0) {
          throw new Error(
            `Cambio en la estructura del formulario: no se encontró el campo "${field.label}" (${field.selector}).`
          );
        }
        await inputEl.scrollIntoViewIfNeeded();
        await inputEl.fill(field.value);
      }

      const notesText = options.notes || process.env.BONZO_DEFAULT_NOTES || '';
      if (notesText) {
        const notesEl = modal.locator(`#DOPBSPCalendar-form-field${calId}_5`);
        if ((await notesEl.count()) > 0) {
          await notesEl.fill(notesText);
        }
      }

      // Seleccionar "Pago en instalaciones" si existe radio explícito
      const arrivalPayment = modal
        .locator(`#DOPBSPCalendar-payment-arrival${calId}, input[name="DOPBSPCalendar-payment${calId}"][value="arrival"]`)
        .first();
      if ((await arrivalPayment.count()) > 0 && !(await arrivalPayment.isChecked())) {
        await arrivalPayment.check();
      }

      // Aceptar Términos y Condiciones
      const termsCheckbox = modal.locator(`#DOPBSPCalendar-terms-and-conditions${calId}`).first();
      if ((await termsCheckbox.count()) > 0 && !(await termsCheckbox.isChecked())) {
        await termsCheckbox.scrollIntoViewIfNeeded();
        await termsCheckbox.check();
      }

      // 4. Detectar si el portal presenta CAPTCHA / verificación humana
      const captchaFound = await detectCaptchaWidget(page);
      if (captchaFound) {
        const captchaShot = path.join(screenshotsDir, `captcha-${options.date}-sala${room.number}.png`);
        await page.screenshot({ path: captchaShot, fullPage: false });

        if (!headed) {
          throw new Error(
            `CAPTCHA_REQUIRED: El portal ha mostrado una verificación anti-bot (${captchaFound}). ` +
              `Reejecuta con --headed para completarla manualmente. Captura guardada en: ${captchaShot}`
          );
        }

        console.log(
          `⚠️  Verificación humana detectada (${captchaFound}). Complétala manualmente en la ventana del navegador...`
        );
        const rl = readline.createInterface({ input, output });
        await rl.question('Pulsa ENTER cuando hayas completado la verificación para continuar: ');
        rl.close();
      }

      const submitBtn = modal
        .locator(`#DOPBSPCalendar-submit${calId}, button:has-text("Reservar"), input[value="Reservar"]`)
        .first();
      if ((await submitBtn.count()) === 0) {
        throw new Error(
          `No se encontró el botón de envío "Reservar" (#DOPBSPCalendar-submit${calId}).`
        );
      }

      // 5. En modo DRY-RUN: capturar evidencia y salir SIN enviar la reserva
      if (dryRun) {
        await submitBtn.scrollIntoViewIfNeeded();
        const dryShot = path.join(screenshotsDir, `dry-run-${options.date}-sala${room.number}.png`);
        await page.screenshot({ path: dryShot, fullPage: false });
        console.log(`🧪 [DRY-RUN] Formulario completado correctamente. NO se ha pulsado "Reservar".`);
        console.log(`📸 Captura guardada en: ${dryShot}`);

        return {
          status: 'dry_run_ready',
          room: room.name,
          roomNumber: room.number,
          calendarId: calId,
          date: options.date,
          start: options.start,
          end: options.end,
          customer,
          screenshotPath: dryShot,
        };
      }

      // 6. Envío real de la solicitud de reserva
      await submitBtn.scrollIntoViewIfNeeded();
      await submitBtn.click();

      // Esperar mensaje de respuesta de DOPBSP
      const msgLocator = modal.locator(`#DOPBSPCalendar-message${calId}, .DOPBSPCalendar-message`).first();
      await page.waitForFunction(
        (id) => {
          const el =
            document.querySelector(`#DOPBSPCalendar-message${id}`) ||
            document.querySelector(`#DOPBSPCalendar${id} .DOPBSPCalendar-message`);
          return el && (el.textContent || '').trim().length > 5;
        },
        calId,
        { timeout: 25000 }
      );

      const confirmationMessage = (await msgLocator.innerText()).trim();
      const confirmationShot = path.join(
        screenshotsDir,
        `booking-${options.date}-sala${room.number}-${Date.now()}.png`
      );
      await page.screenshot({ path: confirmationShot, fullPage: false });

      const isError = /error|no disponible|inválid|incomplet/i.test(confirmationMessage);
      if (isError) {
        throw new Error(
          `El portal devolvió un error al enviar la reserva: "${confirmationMessage}". Captura: ${confirmationShot}`
        );
      }

      console.log(`🎉 Solicitud enviada en ${room.name}`);
      console.log(`📨 Mensaje del portal: "${confirmationMessage}"`);
      console.log(`📸 Captura guardada en: ${confirmationShot}`);
      console.log(
        `⏳ Nota: Bonzo aprueba las reservas de "Pago en instalaciones" manualmente. ` +
          `El evento se creará en Google Calendar cuando llegue el correo "Tu solicitud de reserva de sala ha sido aprobada."`
      );

      return {
        status: 'submitted_pending_approval',
        room: room.name,
        roomNumber: room.number,
        calendarId: calId,
        date: options.date,
        start: options.start,
        end: options.end,
        confirmationMessage,
        screenshotPath: confirmationShot,
        customer,
      };
    }

    // Ninguna de las salas priorizadas está disponible
    const checkedNames = candidateRooms.map((r) => r.shortName).join(', ');
    const summary = triedRooms.map((t) => `  - ${t.room}: ${t.reason}`).join('\n');
    const unavailableError = new Error(
      `NO_PREFERRED_ROOM_AVAILABLE: Ninguna de las salas priorizadas (${checkedNames}) está disponible ` +
        `el ${options.date} de ${options.start} a ${options.end}. No se ha realizado ninguna reserva.\nDetalle:\n${summary}`
    );
    unavailableError.code = 'NO_PREFERRED_ROOM_AVAILABLE';
    unavailableError.triedRooms = triedRooms;
    throw unavailableError;
  } catch (err) {
    const errorShot = path.join(screenshotsDir, `error-${options.date}-${Date.now()}.png`);
    await page.screenshot({ path: errorShot, fullPage: false }).catch(() => {});
    err.screenshotPath = err.screenshotPath || errorShot;
    throw err;
  } finally {
    if (!options.keepOpen) {
      await browser.close();
    }
  }
}

async function closeModal(modal) {
  const closeBtn = modal.locator('.emodal-close, a.emodal-close').first();
  if ((await closeBtn.count()) > 0 && (await closeBtn.isVisible())) {
    await closeBtn.click();
    await modal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  } else {
    await modal.page().keyboard.press('Escape');
    await modal.page().waitForTimeout(300);
  }
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    if (['dry-run', 'headed', 'keep-open', 'help'].includes(key)) {
      args[key] = true;
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      args[key] = argv[++i];
    }
  }
  return args;
}

// Ejecución directa desde CLI
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
Uso:
  node src/book-room.mjs --date YYYY-MM-DD --start HH:MM --end HH:MM [opciones]

Opciones:
  --date YYYY-MM-DD   Día del ensayo (obligatorio)
  --start HH:MM       Hora de inicio en punto, ej. 19:00 (obligatorio)
  --end HH:MM         Hora de fin en punto, ej. 21:00 (obligatorio)
  --room <1..9|name>  Sala concreta (ej. "2", "Canciller", "Sala 7"). Si se omite, busca la primera disponible.
  --notes "..."       Notas opcionales para el campo Mensaje (Backline, Notas..)
  --dry-run           Rellena todo y guarda captura SIN enviar la reserva
  --headed            Muestra el navegador (recomendado si aparece verificación humana)
`);
    process.exit(0);
  }

  bookRehearsalRoom({
    date: args.date,
    start: args.start,
    end: args.end,
    room: args.room,
    notes: args.notes,
    dryRun: args['dry-run'],
    headed: args.headed,
    keepOpen: args['keep-open'],
  })
    .then((result) => {
      console.log('\nResultado JSON:\n' + JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(`\n❌ Error en la reserva: ${err.message}`);
      if (err.screenshotPath) {
        console.error(`📸 Captura de diagnóstico: ${err.screenshotPath}`);
      }
      process.exit(1);
    });
}
