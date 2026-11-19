"""Pruebas del control de accesos (mismo nivel de Trazza) en api-rotadores:
bloqueo guardado en la base, desbloqueo por el Admin, aviso de claves débiles e historial de cambios a cuentas.

Corre contra la API nueva LOCAL (puerto 3102) y un Postgres LOCAL de prueba; relee la base con psql.
Requiere los usuarios de prueba de pruebas_api.py más "tdebil" (Rotador, clave "1234" en texto).
Uso: python3 -I pruebas/pruebas_accesos.py
"""
import json, subprocess, urllib.request, urllib.error, os

API = "http://localhost:3102"
CLAVE = os.environ.get("CLAVE_PRUEBA", "Prueba-local-99")
PSQL = ["/opt/homebrew/opt/postgresql@16/bin/psql", "-h", "/tmp", "-p", "5433", "-U", "postgres", "-d", "rotadores_prueba", "-Atc"]


def sql(q):
    return subprocess.run(PSQL + [q], capture_output=True, text=True).stdout.strip()


def pedir(ruta, metodo="GET", cuerpo=None, token=None):
    h = {"Content-Type": "application/json"}
    if token: h["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(API + ruta, data=json.dumps(cuerpo).encode() if cuerpo is not None else None, headers=h, method=metodo)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            t = r.read(); return r.status, (json.loads(t) if t else None)
    except urllib.error.HTTPError as e:
        t = e.read()
        try: return e.code, json.loads(t)
        except Exception: return e.code, t.decode()[:120]


def login(usuario, clave=CLAVE):
    return pedir("/usuarios/login", "POST", {"usuario": usuario, "password": clave})


def tok(usuario, clave=CLAVE):
    return (login(usuario, clave)[1] or {}).get("token")


def cuenta(usuario, t):
    s, lista = pedir("/usuarios", token=t)
    return next((u for u in lista if u["Usuario"] == usuario), None) if s == 200 else None


def id_de(usuario):
    return sql(f"select id from progreso.usuarios_rotadores where \"Usuario\"='{usuario}'")


res = []


def caso(cid, desc, esperado, fn):
    try: s, det = fn()
    except Exception as e: s, det = 0, f"excepción: {e!r}"
    res.append({"id": cid, "desc": desc, "esperado": esperado, "obtenido": s, "detalle": det, "status": "PASS" if s == esperado else "FAIL"})
    print(f"{res[-1]['status']}  {cid}  {desc}  ->  {s}", flush=True)


sql("delete from progreso.accesos_rotadores; delete from progreso.historial_usuarios")
ADMIN = tok("tadmin")

# ---------- Tablas ----------
def s00():
    t = sql("select string_agg(table_name, ',' order by table_name) from information_schema.tables where table_schema='progreso' and table_name in ('accesos_rotadores','historial_usuarios')")
    return (200 if t == "accesos_rotadores,historial_usuarios" else 500), f"tablas: {t}"
caso("S00", "La API crea sola las tablas nuevas en una base con el esquema anterior", 200, s00)

# ---------- Claves débiles ----------
def s01():
    s, _ = login("tdebil", "1234")
    u = cuenta("tdebil", ADMIN)
    base = sql("select \"ClaveDebil\" from progreso.accesos_rotadores where \"Usuario\"='tdebil'")
    return (s if u and u["ClaveDebil"] is True else 500), f"entra: {s} · ClaveDebil={u and u['ClaveDebil']} · base: {base}"
caso("S01", "Quien entra con clave débil (1234) queda marcado para el Admin", 200, s01)


def s02():
    u = cuenta("tadmin", ADMIN)
    return (200 if u and u["ClaveDebil"] is False and u["UltimoIngreso"] else 500), f"tadmin ClaveDebil={u and u['ClaveDebil']} · último ingreso {u and u['UltimoIngreso']}"
caso("S02", "Clave segura: no queda marcada y se ve el último ingreso", 200, s02)


def s03():
    s, r = pedir(f"/usuarios/{id_de('tdebil')}", "PATCH", {"Usuario": "tdebil", "Password": "Rt4821-kmpw"}, ADMIN)
    u = cuenta("tdebil", ADMIN)
    return (s if u and u["ClaveDebil"] is False else 500), f"cambio: {s} · ClaveDebil ahora={u and u['ClaveDebil']}"
caso("S03", "El Admin le cambia la clave: deja de estar marcada como débil", 200, s03)

# ---------- Bloqueo guardado en la base ----------
def s04():
    cod = [login("trot", "mala-1")[0] for _ in range(5)]
    s, r = login("trot")
    hasta = sql("select \"BloqueadoHasta\" > now() from progreso.accesos_rotadores where \"Usuario\"='trot'")
    return s, f"intentos {cod} · con la clave correcta: {s} ({(r or {}).get('error', '')[:70]}) · bloqueo guardado en la base: {hasta}"
caso("S04", "5 intentos fallidos bloquean y el bloqueo queda guardado en la base", 429, s04)


def s05():
    u = cuenta("trot", ADMIN)
    return (200 if u and u["BloqueadoHasta"] else 500), f"el Admin ve: BloqueadoHasta={u and u['BloqueadoHasta']}"
caso("S05", "El Admin ve la cuenta bloqueada y hasta qué hora", 200, s05)


def s06():
    return pedir(f"/usuarios/{id_de('trot')}/desbloquear", "POST", {}, tok("tsup"))
caso("S06", "Supervisor intenta desbloquear (solo el Admin)", 403, s06)


def s07():
    return pedir(f"/usuarios/{id_de('trot')}/desbloquear", "POST", {})
caso("S07", "Desbloquear sin sesión", 401, s07)


def s08():
    s, r = pedir(f"/usuarios/{id_de('trot')}/desbloquear", "POST", {}, ADMIN)
    s2, _ = login("trot")
    return (s if s2 == 200 else 500), f"desbloquear: {s} · luego entra con su clave: {s2}"
caso("S08", "El Admin desbloquea y la persona vuelve a entrar", 200, s08)


def s09():
    return pedir("/usuarios/no-existe/desbloquear", "POST", {}, ADMIN)
caso("S09", "Desbloquear una cuenta que no existe", 404, s09)

# ---------- Historial de cambios a las cuentas ----------
def s10():
    sql("delete from progreso.usuarios_rotadores where \"Usuario\"='thist'")
    pedir("/usuarios", "POST", {"Nombre": "Tmp Historial", "Usuario": "thist", "Password": "Rt9911-abcd", "Rol": "Rotador"}, ADMIN)
    i = id_de("thist")
    pedir(f"/usuarios/{i}", "PATCH", {"Rol": "Supervisor"}, ADMIN)
    pedir(f"/usuarios/{i}", "PATCH", {"Activo": "No"}, ADMIN)
    pedir(f"/usuarios/{i}", "DELETE", token=ADMIN)
    s, h = pedir("/usuarios/historial", token=ADMIN)
    mios = [f"{x['Accion']}: {x['Usuario']} ({x['Detalle']}) por {x['Admin']}" for x in h if x["Usuario"] in ("thist", "trot", "tdebil")] if s == 200 else h
    acciones = {x["Accion"] for x in h} if s == 200 else set()
    ok = {"Usuario creado", "Usuario modificado", "Usuario eliminado", "Usuario desbloqueado"} <= acciones
    return (s if ok else 500), " | ".join(mios[:7])
caso("S10", "Historial: creado, modificado (rol, desactivado, clave), desbloqueado y eliminado, con quién lo hizo", 200, s10)


def s11():
    return pedir("/usuarios/historial", token=tok("tsup"))
caso("S11", "Supervisor intenta ver el historial de cuentas (solo el Admin)", 403, s11)


def s12():
    s, lista = pedir("/usuarios", token=ADMIN)
    con_clave = sum(1 for u in lista if "Password" in u) if s == 200 else "-"
    return (s if con_clave == 0 else 500), f"usuarios con contraseña en la respuesta: {con_clave}"
caso("S12", "El listado con los estados nuevos sigue sin exponer contraseñas", 200, s12)

print(f"\n{sum(r['status'] == 'PASS' for r in res)}/{len(res)} PASS")
json.dump(res, open(os.environ.get("SALIDA_ACCESOS", "resultados_accesos.json"), "w"), ensure_ascii=False, indent=1)
