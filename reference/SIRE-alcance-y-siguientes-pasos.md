# SIRE: alcance, límites y siguientes pasos

Contexto de las decisiones que llevaron al módulo SIRE tal como está, y de lo que
deliberadamente quedó fuera. Complementa a `PDR-microservicio-sunat.md`, que es la
especificación original del servicio de emisión.

Última revisión: agosto de 2026.

---

## 1. Qué está implementado

Descarga de la **propuesta del RVIE** (Registro de Ventas e Ingresos Electrónico) y
conciliación contra `electronic_documents`. Sólo lectura. Detalles técnicos en
`CLAUDE.md`; aquí sólo el porqué.

**Por qué vive en este servicio y no en `facturafacil-api`.** El SIRE pide el token
con `grant_type=password`: además del par `client_id`/`client_secret` exige el
usuario SOL (RUC concatenado) y la **clave SOL**. `facturafacil-api` nunca almacena
esa clave —es una invariante explícita suya, con pruebas que la verifican— mientras
que aquí ya estaban las cuatro credenciales cifradas por tenant. Ninguna empresa que
ya emita guías de remisión necesita registrar nada nuevo.

**Por qué sólo lectura.** Tres razones independientes, cualquiera de ellas
suficiente:

1. Aceptar o reemplazar la propuesta tiene **efecto legal** sobre el registro del
   contribuyente.
2. Reemplazarla con los datos de este servicio **omitiría** los comprobantes que la
   empresa emita por otros canales (portal SOL, otro proveedor, otro sistema). El
   registro quedaría incompleto.
3. Los servicios de carga exigen un cliente TUS; ver §4.

---

## 2. Lo único que falta para darlo por bueno

El SIRE **no tiene ambiente de pruebas**: SUNAT expone una sola URL productiva. Todo
se construyó y probó contra un servidor HTTP local que imita las respuestas del
manual.

El riesgo concreto no es el transporte —el ciclo ticket/descarga es mecánico— sino
el **mapa de columnas del archivo plano** (`CAMPOS_PROPUESTA` en
`src/sire/propuesta.ts`). Está armado con el Anexo N.º 2 de la RS 112-2021/SUNAT y
sus modificatorias. Los campos 1-4, 7-13 y 26-32 están confirmados contra el texto
de la resolución; los campos 5, 6 y 14-25 provienen de la estructura consolidada del
registro 14.1 y **no** están verificados.

Si el mapa está corrido, la conciliación no falla: **miente**. Por eso existe
`pnpm verificar:rvie`.

> **Esto no está bloqueado por tener credenciales de API.** El verificador acepta un
> archivo local, así que basta con entrar al portal SOL con cualquier RUC que ya use
> SIRE, descargar la propuesta a mano y pasársela. Es la vía más rápida y no requiere
> registrar la empresa en el servicio.

---

## 3. RCE (compras): por qué no está

No hay ningún soporte de RCE. La decisión no fue de esfuerzo, sino de utilidad.

**El transporte ya está casi hecho.** SUNAT comparte servicios entre ambos libros:
consultar ticket y descargar archivo cuelgan de `/rvierce/gestionprocesosmasivos/…`,
y `descargarArchivo` ya recibe `codLibro` como parámetro.

Faltaría:

| Qué | Detalle |
| --- | --- |
| Endpoint propio | `…/libros/rce/propuesta/web/propuesta/{periodo}/exportacioncomprobantepropuesta`, con `codOrigenEnvio=2` obligatorio. No se llama `exportapropuesta`. |
| Código de libro | `080000` (RVIE es `140000`). |
| Columna `libro` | En `sire_solicitudes` y `sire_propuesta_items`, **y dentro del índice único**. Sin ella, una factura que emitiste y otra que te emitió un proveedor pueden compartir tipo+serie+correlativo y colisionar. |
| Mapa de columnas propio | La estructura del RCE es distinta: proveedor en vez de cliente, crédito fiscal, etc. |

**El bloqueo real es que no hay contra qué conciliar.** Ni este servicio ni
`facturafacil-api` guardan comprobantes de compra: `electronic_documents` es
estrictamente del lado emisor, y no existe ninguna tabla de compras ni ingesta de
XML/CDR de terceros. El RCE quedaría en "descargar y guardar", sin la parte que da
valor al RVIE.

Una nota del manual, por si se retoma: marca `numSerieCDP` y `numCDP` como
obligatorios en la exportación de la propuesta, lo cual no encaja con una descarga
de periodo completo. Parece errata suya; hay que probarlo.

---

## 4. El camino de escritura y el "cliente TUS en Java"

El manual dice que los servicios de carga «deben ser desarrollados en el lenguaje
JAVA» y remite a `tus-java-client` 0.5.0.

**Eso no es una restricción del protocolo.** TUS es un protocolo HTTP abierto
(tus.io). La prueba está en el propio ejemplo de SUNAT: lo que documentan como
"Headers (metadata)" es el header **`Upload-Metadata` estándar de TUS 1.0** —pares
`clave base64(valor)` separados por coma—. Decodificado:

```
filename        LE20100176450202302001404000311102.zip
filetype        application/zip
numRuc          20100176450
perTributario   202302
codLibro        140000
```

Nada propietario. El flujo es `POST` de creación con `Upload-Length` +
`Upload-Metadata`, y luego `PATCH` con `Content-Type: application/offset+octet-stream`
y `Upload-Offset`. Se implementa en Node con `tus-js-client` (corre en servidor) o a
mano con `undici`. Refuerza la lectura que el propio anexo admita que la librería
Java «tiene algunas deficiencias para la gestión de los mensajes de retorno y error»
y haya que parchearla: es una queja sobre una librería, no un requisito.

**Dónde NO debe vivir la subida:**

- **En la app móvil, nunca.** El token de subida exige la clave SOL. Ponerla en un
  teléfono reabre justo el agujero que esta arquitectura evita, y multiplicado por N
  dispositivos. Además el manual prohíbe consumir el SIRE desde un cliente web
  (CORS), son escrituras con efecto legal que conviene que salgan de un único punto
  auditable, y habría que implementarlo dos veces (Kotlin y Swift).
- **En un microservicio aparte, tampoco.** Tendría que recibir la clave SOL o
  proxear tokens: superficie extra sin ganancia. Va en este servicio, que ya tiene
  credenciales, cliente OAuth2, storage y cola con reintentos.

Si algún día se demostrara que la JVM es obligatoria de verdad, la forma correcta
sería un **sidecar estrecho**: recibe un bearer ya emitido más el archivo y hace
sólo el push TUS. Las credenciales nunca salen de `sunat-service`. Es plan B, no
punto de partida.

Y el detalle de diseño que se olvida: TUS existe para subidas reanudables sobre
conexiones malas —un móvil en datos—, pero la solución correcta es que el teléfono
suba el archivo (un TXT zipeado, pequeño) a la API y que el **servidor** haga el push
reanudable con conexión estable.

---

## 5. El módulo de compras no es de captura

Cuando se retome, conviene tener claro que **no es una pantalla de digitación**. Las
filas nacen de la propuesta de SUNAT; el usuario no teclea sus compras. Pero tampoco
es un visor de sólo lectura. Son tres cosas:

1. **Revisar** — las facturas electrónicas que los proveedores emitieron al RUC. Es
   el grueso y llega gratis.
2. **Complementar** — lo que SUNAT no propone. Sobre todo los **no domiciliados**
   (servicios del exterior), a los que el manual del RCE dedica un bloque funcional
   entero. También importaciones y comprobantes físicos.
3. **Decidir** — y aquí está la diferencia real con ventas. La RS 138-2023:

   > la complementación de la propuesta de RCE permite no solo incluir documentos o
   > incluir, **modificar o reubicar** determinada información, a diferencia de la
   > complementación de la propuesta de RVIE que **solo permite incluir documentos**

   "Reubicar" es mover una compra a otro periodo: el uso diferido del crédito fiscal,
   que puede tomarse hasta 12 meses después. Es una decisión del contribuyente, no un
   dato de SUNAT, y es donde un módulo aporta valor real.

En ventas esto no existe —el RVIE sólo admite añadir—, y por eso allí "descargar y
conciliar" bastaba.

**Consecuencia incómoda:** con el alcance de sólo lectura, esas decisiones no pueden
llegar a SUNAT; habría que aplicarlas a mano en el portal SOL. Hay que elegir entre
un módulo de *preparación* (produce un informe para el contador) o de *cierre
completo* (requiere abrir el camino de escritura de §4).

**Calendario:** la propuesta aparece recién desde el segundo día calendario del mes
siguiente. Es una herramienta de cierre mensual, no un control de gastos en tiempo
real. Para "cuánto llevo gastado este mes" el SIRE no sirve y haría falta captura
propia.

Detalle a favor: el sync de `facturafacil-api` (`GET /businesses/:id/sync`) ya baja
deltas de todas las entidades con un cursor global y tombstones, así que añadir
`purchases` es barato.

---

## 6. Secuencia recomendada

1. **Validar el mapa de columnas** con una propuesta real (§2). No depende de tener
   credenciales de API. Es lo más barato y lo que más despeja: si el mapa está mal,
   lo estará igual en el RCE, que es la misma familia de anexos.
2. **Descarga del RCE** (§3), una vez confirmado el formato.
3. **Módulo de compras** (§5), alimentado por la propuesta, con el alcance decidido.

El camino de escritura (§4) sólo entra si se opta por cierre completo.
