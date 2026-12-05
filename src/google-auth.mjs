#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { google } from 'googleapis';

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar.events',
];

/**
 * Crea un cliente OAuth2 autenticado para Gmail y Google Calendar.
 * Requiere haber ejecutado `npm run auth` previamente si no existe el token guardado.
 */
export async function getGoogleAuthClient() {
  const credentialsPath = path.resolve(
    process.env.GOOGLE_CREDENTIALS_PATH || './credentials/google-oauth-client.json'
  );
  const tokenPath = path.resolve(
    process.env.GOOGLE_TOKEN_PATH || './credentials/google-token.json'
  );

  let rawCredentials;
  try {
    rawCredentials = JSON.parse(await fs.readFile(credentialsPath, 'utf8'));
  } catch {
    throw new Error(
      `No se encontró el archivo de credenciales OAuth en ${credentialsPath}. ` +
        `Descárgalo desde Google Cloud Console (APIs y servicios -> Credenciales -> ID de cliente OAuth para app de escritorio).`
    );
  }

  const config = rawCredentials.installed || rawCredentials.web;
  if (!config) {
    throw new Error(`El JSON de credenciales OAuth en ${credentialsPath} no tiene bloque "installed" ni "web".`);
  }

  const oAuth2Client = new google.auth.OAuth2(
    config.client_id,
    config.client_secret,
    config.redirect_uris?.[0] || 'http://localhost'
  );

  try {
    const token = JSON.parse(await fs.readFile(tokenPath, 'utf8'));
    oAuth2Client.setCredentials(token);

    // Persistir automáticamente si Google refresca el access_token
    oAuth2Client.on('tokens', async (tokens) => {
      const merged = { ...token, ...tokens };
      await fs.writeFile(tokenPath, JSON.stringify(merged, null, 2), 'utf8');
    });

    return oAuth2Client;
  } catch {
    throw new Error(
      `No existe token OAuth en ${tokenPath}. Ejecuta primero: npm run auth`
    );
  }
}

/**
 * Flujo interactivo inicial para autorizar Gmail + Google Calendar y guardar el refresh_token.
 */
async function runInteractiveAuth() {
  const credentialsPath = path.resolve(
    process.env.GOOGLE_CREDENTIALS_PATH || './credentials/google-oauth-client.json'
  );
  const tokenPath = path.resolve(
    process.env.GOOGLE_TOKEN_PATH || './credentials/google-token.json'
  );

  const rawCredentials = JSON.parse(await fs.readFile(credentialsPath, 'utf8'));
  const config = rawCredentials.installed || rawCredentials.web;
  const oAuth2Client = new google.auth.OAuth2(
    config.client_id,
    config.client_secret,
    config.redirect_uris?.[0] || 'http://localhost'
  );

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: GOOGLE_SCOPES,
  });

  console.log('\n🔐 Autorización OAuth2 de Google (Gmail + Google Calendar)\n');
  console.log('1. Abre esta URL en tu navegador e inicia sesión con tu cuenta de Google:\n');
  console.log(`   ${authUrl}\n`);
  console.log(
    '2. Tras autorizar, el navegador redirigirá a http://localhost/?code=... ' +
      '(aunque dé error de conexión, copia el parámetro "code" de la barra de direcciones).\n'
  );

  const rl = readline.createInterface({ input, output });
  const rawInput = (await rl.question('Pega aquí el código o la URL completa de redirección: ')).trim();
  rl.close();

  let code = rawInput;
  if (rawInput.startsWith('http')) {
    const parsed = new URL(rawInput);
    code = parsed.searchParams.get('code') || '';
  }

  if (!code) {
    throw new Error('No se recibió un código de autorización válido.');
  }

  const { tokens } = await oAuth2Client.getToken(code);
  await fs.mkdir(path.dirname(tokenPath), { recursive: true });
  await fs.writeFile(tokenPath, JSON.stringify(tokens, null, 2), 'utf8');

  console.log(`\n✅ Token OAuth guardado correctamente en ${tokenPath}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runInteractiveAuth().catch((err) => {
    console.error(`❌ Error de autenticación: ${err.message}`);
    process.exit(1);
  });
}
