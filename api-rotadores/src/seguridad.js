// Seguridad de la API: sesiones firmadas, contraseñas cifradas, permisos por
// rol y bloqueo por intentos fallidos. Solo usa el modulo "crypto" de Node
// (sin dependencias nuevas).
import 'dotenv/config';
import crypto from 'node:crypto';
import { pool, tabla } from './db.js';

export const ROLES = ['Admin', 'Supervisor', 'Programador', 'Rotador'];

// ---------- Secreto para firmar sesiones ----------
// Obligatorio y largo: sin el, la API no arranca (nunca un valor por defecto).
const SECRETO = process.env.AUTH_SECRET || '';
if (SECRETO.length < 32) {
  console.error('Falta AUTH_SECRET (minimo 32 caracteres) en el .env. La API no arranca sin el. Ver .env.example.');
  process.exit(1);
}
const HORAS_SESION = Number(process.env.SESION_HORAS || 12); // cubre un turno completo de 8 h con margen

const b64 = (buf) => Buffer.from(buf).toString('base64url');

// Token = base64url(datos).base64url(HMAC-SHA256). Los datos no son secretos
// (id, usuario, nombre, rol, vencimiento); la firma impide alterarlos.
export function crearToken(usuario) {
  const datos = b64(JSON.stringify({
    id: usuario.id, usuario: usuario.Usuario, nombre: usuario.Nombre, rol: usuario.Rol,
    exp: Date.now() + HORAS_SESION * 3600 * 1000,
  }));
  const firma = b64(crypto.createHmac('sha256', SECRETO).update(datos).digest());
  return `${datos}.${firma}`;
}

export function leerToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [datos, firma] = token.split('.');
  const esperada = b64(crypto.createHmac('sha256', SECRETO).update(datos).digest());
  const a = Buffer.from(firma || ''), b = Buffer.from(esperada);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const s = JSON.parse(Buffer.from(datos, 'base64url').toString());
    return s.exp > Date.now() && ROLES.includes(s.rol) ? s : null;
  } catch {
    return null;
  }
}

// ---------- Middleware: exige sesion y, si se indican, ciertos roles ----------
// El token llega en "Authorization: Bearer ...". Solo los flujos de eventos
// (EventSource no permite cabeceras) lo aceptan en ?token=.
export function exigirSesion(...roles) {
  return (req, res, next) => {
    const cabecera = req.get('authorization') || '';
    const token = cabecera.startsWith('Bearer ') ? cabecera.slice(7)
      : req.path.endsWith('/eventos') ? req.query.token : null;
    const sesion = leerToken(token);
    if (!sesion) return res.status(401).json({ error: 'sesion' });
    if (roles.length && !roles.includes(sesion.rol)) {
      console.warn(`Acceso denegado: ${sesion.usuario} (${sesion.rol}) -> ${req.method} ${req.baseUrl}${req.path}`);
      return res.status(403).json({ error: 'Tu rol no tiene permiso para esta acción.' });
    }
    req.sesion = sesion;
    next();
  };
}

// ---------- Contraseñas ----------
// Formato guardado: scrypt$<sal hex>$<hash hex>. Las contraseñas viejas en
// texto plano se aceptan UNA vez y se cifran en ese mismo ingreso.
export const MARCA_SIN_CLAVE = '__ASIGNAR_CLAVE__';

export function cifrarClave(clave) {
  const sal = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(clave), sal, 64);
  return `scrypt$${sal.toString('hex')}$${hash.toString('hex')}`;
}

export function compararClave(clave, guardada) {
  if (!guardada || guardada === MARCA_SIN_CLAVE) return { ok: false };
  if (guardada.startsWith('scrypt$')) {
    const [, sal, hash] = guardada.split('$');
    const calculado = crypto.scryptSync(String(clave), Buffer.from(sal, 'hex'), 64);
    const esperado = Buffer.from(hash, 'hex');
    return { ok: esperado.length === calculado.length && crypto.timingSafeEqual(calculado, esperado) };
  }
  const a = Buffer.from(String(clave)), b = Buffer.from(String(guardada));
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b), migrar: true };
}

// Clave aceptable: 8+ caracteres, con letras y numeros, no comun, distinta del usuario
const COMUNES = ['12345678', 'password', 'contraseña', 'rotadores', 'qwerty123', 'abc12345'];
export function claveDebil(clave, usuario = '') {
  const c = String(clave || '').toLowerCase();
  return c.length < 8 || !/\p{L}/u.test(c) || !/\d/.test(c) || COMUNES.includes(c) || c === String(usuario).toLowerCase();
}

// ---------- Control de accesos guardado en la base (igual que Trazza) ----------
// 5 fallos en 15 min bloquean el usuario 15 min. Cuenta aunque el usuario no
// exista, para no revelar cuales existen. Queda en la tabla accesos_rotadores:
// sobrevive a reinicios de la API y vale aunque corran varias copias.
// Si la tabla no existe todavia (schema.sql sin correr y sin permiso para
// crearla), sigue funcionando en memoria y lo avisa en el registro.
const MAX_FALLOS = 5, VENTANA_MIN = 15, BLOQUEO_MIN = 15;
const ACCESOS = tabla('accesos_rotadores');
const HISTORIAL_USUARIOS = tabla('historial_usuarios');
let enBase = true;
const memoria = new Map();

// Crea las tablas si faltan (es seguro: "if not exists"). Se llama al arrancar.
export async function asegurarTablasAccesos() {
  try {
    await pool.query(`create table if not exists ${ACCESOS} ("Usuario" text primary key, "Fallos" integer not null default 0, "UltimoFallo" timestamptz, "BloqueadoHasta" timestamptz, "UltimoIngreso" timestamptz, "ClaveDebil" text check ("ClaveDebil" in ('Si', 'No')))`);
    await pool.query(`create table if not exists ${HISTORIAL_USUARIOS} (id text primary key default gen_random_uuid()::text, "Fecha" timestamptz not null default now(), "Admin" text not null, "Accion" text not null, "Usuario" text not null, "Detalle" text)`);
    enBase = true;
  } catch (err) {
    try { await pool.query(`select 1 from ${ACCESOS} limit 1`); enBase = true; } // existen aunque no se puedan crear
    catch { enBase = false; console.error(`No existe ${ACCESOS}: correr schema.sql. Mientras tanto el bloqueo por intentos funciona en memoria.`, err.message); }
  }
}

export async function minutosBloqueo(usuario) {
  if (!enBase) { const r = memoria.get(usuario); return r?.hasta > Date.now() ? Math.ceil((r.hasta - Date.now()) / 60000) : 0; }
  const { rows } = await pool.query(`select ceil(extract(epoch from ("BloqueadoHasta" - now())) / 60)::int as min from ${ACCESOS} where "Usuario" = $1 and "BloqueadoHasta" > now()`, [usuario]);
  return rows[0]?.min ? Math.max(1, rows[0].min) : 0;
}

export async function registrarFallo(usuario) {
  let fallos;
  if (!enBase) {
    const ahora = Date.now(), r = memoria.get(usuario);
    fallos = r && ahora - r.ultimo < VENTANA_MIN * 60000 ? r.fallos + 1 : 1;
    memoria.set(usuario, { fallos, ultimo: ahora, hasta: fallos >= MAX_FALLOS ? ahora + BLOQUEO_MIN * 60000 : 0 });
  } else {
    // Una sola operación atómica: si el último fallo fue hace más de la ventana, vuelve a empezar
    const { rows } = await pool.query(
      `insert into ${ACCESOS} ("Usuario", "Fallos", "UltimoFallo") values ($1, 1, now())
       on conflict ("Usuario") do update set "Fallos" = case when ${ACCESOS}."UltimoFallo" is null or ${ACCESOS}."UltimoFallo" < now() - interval '${VENTANA_MIN} minutes' then 1 else ${ACCESOS}."Fallos" + 1 end, "UltimoFallo" = now()
       returning "Fallos"`, [usuario]);
    fallos = rows[0].Fallos;
    if (fallos >= MAX_FALLOS) await pool.query(`update ${ACCESOS} set "BloqueadoHasta" = now() + interval '${BLOQUEO_MIN} minutes', "Fallos" = 0 where "Usuario" = $1`, [usuario]);
  }
  if (fallos >= MAX_FALLOS) {
    console.warn(`Usuario bloqueado por intentos fallidos: ${usuario}`);
    return { quedan: 0, bloqueado: true };
  }
  return { quedan: MAX_FALLOS - fallos, bloqueado: false };
}

// Ingreso correcto: limpia fallos y guarda si la contraseña con la que entró es débil
export async function registrarIngreso(usuario, debil) {
  if (!enBase) { memoria.delete(usuario); return; }
  await pool.query(
    `insert into ${ACCESOS} ("Usuario", "Fallos", "UltimoIngreso", "ClaveDebil") values ($1, 0, now(), $2)
     on conflict ("Usuario") do update set "Fallos" = 0, "BloqueadoHasta" = null, "UltimoIngreso" = now(), "ClaveDebil" = excluded."ClaveDebil"`, [usuario, debil ? 'Si' : 'No']);
}

// El Admin cambió la contraseña (siempre segura) o desbloquea: se limpia el bloqueo
export async function claveCambiada(usuario) {
  if (!enBase) { memoria.delete(usuario); return; }
  await pool.query(`insert into ${ACCESOS} ("Usuario", "Fallos", "ClaveDebil") values ($1, 0, 'No') on conflict ("Usuario") do update set "Fallos" = 0, "BloqueadoHasta" = null, "ClaveDebil" = 'No'`, [usuario]);
}
export async function desbloquear(usuario) {
  if (!enBase) { memoria.delete(usuario); return; }
  await pool.query(`update ${ACCESOS} set "Fallos" = 0, "BloqueadoHasta" = null where "Usuario" = $1`, [usuario]);
}

// Estado para la pantalla de Usuarios: { usuario: { bloqueadoHasta, claveDebil, ultimoIngreso } }
export async function estadoAccesos() {
  const out = {};
  if (!enBase) { for (const [u, r] of memoria) if (r.hasta > Date.now()) out[u] = { bloqueadoHasta: new Date(r.hasta).toISOString(), claveDebil: null, ultimoIngreso: null }; return out; }
  const { rows } = await pool.query(`select "Usuario", case when "BloqueadoHasta" > now() then "BloqueadoHasta" end as hasta, "ClaveDebil", "UltimoIngreso" from ${ACCESOS}`);
  for (const r of rows) out[r.Usuario] = { bloqueadoHasta: r.hasta, claveDebil: r.ClaveDebil === null ? null : r.ClaveDebil === 'Si', ultimoIngreso: r.UltimoIngreso };
  return out;
}

// ---------- Historial de cambios a las cuentas ----------
export async function registrarCambioUsuario(admin, accion, usuario, detalle = '') {
  try {
    await pool.query(`insert into ${HISTORIAL_USUARIOS} ("Admin", "Accion", "Usuario", "Detalle") values ($1, $2, $3, $4)`, [admin, accion, usuario, detalle]);
  } catch (err) {
    console.error('No se pudo guardar el historial de usuarios:', err.message);
  }
}
export async function leerHistorialUsuarios(limite = 300) {
  if (!enBase) return [];
  const { rows } = await pool.query(`select * from ${HISTORIAL_USUARIOS} order by "Fecha" desc limit $1`, [limite]);
  return rows;
}
