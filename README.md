# Software de Bodegas · MVP

Punto de venta e inventario para bodegas. **Offline-first**: la caja sigue vendiendo sin internet y sincroniza al volver.

> Plan completo y diagramas: nota **Bodegas** en Obsidian (`Proyectos/Bodegas.md`).

## Estado

Esqueleto funcional del MVP:

- ✅ **Alta del negocio al iniciar**: la primera vez pide razón social, RIF, dirección, teléfono, IVA, serie y plan de contingencia; el cobro queda bloqueado hasta guardar. Luego se edita desde **Negocio**.
- ✅ POS con búsqueda por nombre / código / categoría, carrito y totales en Bs + referencia USD.
- ✅ **Tasa BCV automática** (dolarapi.com) con caché local, recarga manual y respaldo de tasa manual.
- ✅ **Precios anotados en Bs o USD** por producto; se cobran a la tasa del día.
- ✅ **Pantalla de productos**: alta, edición, stock inicial, inversión inicial del lote por producto, valor del inventario y precio al público.
- ✅ **Foto del producto**: se sube desde el formulario, se comprime en el navegador y se muestra en el catálogo, la tabla y el carrito.
- ✅ **Logo del negocio**: se carga desde el alta o desde **Negocio**, se comprime y se guarda con los datos del emisor; se muestra en el panel y en las facturas.
- ✅ **Charcutería por peso**: productos marcados “vender por peso”, pesaje manual en gramos con atajos (100 g, 250 g, 500 g, 1 kg), precio por kg y stock descontado en kg.
- ✅ **Mermas** con motivo (rotura, vencimiento, robo hormiga, otro) y movimiento negativo.
- ✅ **Ajuste de stock** con motivo (compra, conteo, devolución) y **alerta configurable** por producto cuando el stock llega al umbral.
- ✅ **Fiados en Bs o USD**: clientes con nombre, apellido y cédula, venta a crédito con límite, cuentas por cobrar y abonos en ambas monedas.
- ✅ **Módulo de clientes**: alta, edición, búsqueda, dirección y activar/desactivar.
- ✅ Cierre de caja con abonos, fiado del día y neto recibido.
- ✅ **Reporte mensual de ganancias por producto**: ventas, costo de lo vendido, ganancia bruta, margen y orden por ganancia, ventas, cantidad o margen.
- ✅ **Panel de resumen**: al abrir la app se muestra **Resumen** con lo vendido hoy, comparación con ayer, ticket promedio, ítems vendidos, por cobrar, facturas del mes, productos activos, stock bajo y un gráfico de ventas de 7, 30 o 90 días. Todo sale de los datos locales.
- ✅ **Interfaz adaptable**: barra lateral con los módulos, vista **Venta** siempre a un clic, menú compacto en móvil, barra flotante con el resumen del carrito, pagos en dos filas y aviso de **falta por cubrir**.
- ✅ **Inventario por pestañas**: Catálogo, Ajustar stock, Mermas y Nuevo/Editar producto, para que la tabla no quede enterrada bajo los formularios.
- ✅ **Asistente**: chat para preguntar por stock, precios, ventas, ganancias, fiados, inventario, mermas y tasa BCV usando los datos del equipo; opcionalmente conectado a un proveedor de IA (OpenAI, DeepSeek, Gemini, Groq u OpenRouter) con la clave guardada en el servidor.
- ✅ **Tema claro y oscuro**: botón ☀/🌙 al pie de la barra lateral, con la preferencia guardada en el equipo.
- ✅ **Sincronización PC ↔ móvil por WiFi**: la PC hace de servidor local, el móvil se empareja escaneando un QR y los cambios aparecen en ambos en 1–2 segundos.
- ✅ **Facturación con IVA**: facturas con numeración única y consecutiva por serie, emisor y receptor identificados, base imponible, IVA 16% discriminado, operaciones exentas **(E)**, total en Bs y USD con la tasa aplicada.
- ✅ **Notas de crédito y débito** para corregir sin borrar, con numeración propia y control de saldo disponible.
- ✅ **Factura de contingencia** para registrar el talonario físico con serie y consecutivo propios.
- ✅ **Integridad y trazabilidad**: cada factura/nota lleva un hash encadenado; el módulo verifica numeración y cadena, y permite imprimir o guardar en PDF.
- ✅ Pagos mixtos (**Pago Móvil, Divisa, USDT, Tarjeta, Bolívares EFT**) con cálculo de cambio.
- ✅ Persistencia local en **IndexedDB** (ventas, detalle, pagos y movimientos).
- ✅ **Stock calculado por movimientos** (nunca se sobrescribe un número).
- ✅ Cola **outbox** con RPC idempotente por entidad (venta, cliente, fiado, abono, producto, movimiento).
- ⏳ Exportación CSV/PDF y reportes operativos (compras, mermas, turnos).
- ⏳ Sincronización real con Supabase (RPC listas; falta configurar URL/key).

## Cómo ejecutarlo

```bash
cd "Proyecto predeterminado/bodegas"
python3 serve.py
# https://localhost:8443
```

La primera vez genera un certificado autofirmado en `.certs/` y el navegador pide aceptarlo. Para servirlo sin TLS:

```bash
python3 serve.py --http --port 8080
# http://localhost:8080
```

Para abrirlo desde el teléfono en la misma red: `python3 serve.py --host 0.0.0.0`. El certificado autofirmado solo cubre `localhost`, así que en el teléfono habrá que aceptar la advertencia o usar un certificado propio con `--cert` y `--key`.

> El service worker necesita un contexto seguro (`https://localhost` o `http://localhost`); no funciona con `file://`. Si el navegador bloquea el registro por el certificado autofirmado, usa `--http` en local o pasa un certificado de confianza con `--cert` y `--key`.

En producción sirve la carpeta desde un hosting con HTTPS (Cloudflare Pages, Netlify, Vercel o Nginx con Let's Encrypt). Supabase y la API del BCV ya usan HTTPS.

## Primera ejecución: datos del negocio

Al abrir la app por primera vez aparece **Bienvenido a Bodegas**. La venta queda bloqueada hasta guardar los datos mínimos:

1. **Identidad:** razón social o nombre del negocio, RIF, dirección fiscal y teléfono. Opcionalmente, el **logo** de la bodega (PNG, JPG o WebP): se muestra en el panel y en las facturas.
2. **Facturación:** IVA general (16% por defecto), serie de este equipo y plan de contingencia.
3. **Revisión:** el catálogo y los clientes de ejemplo se cargan automáticamente; se editan o borran desde **Productos** y **Clientes**.

Los datos se guardan en `meta` como emisor (`fiscal_issuer`) y son los mismos que usa la factura. Después se pueden cambiar desde **Negocio** en la barra lateral, sin tocar las facturas ya emitidas. Si el equipo se sincroniza, el perfil del negocio viaja a los demás; la serie y la numeración siguen siendo locales de cada equipo.

## Sincronización PC ↔ móvil por WiFi

La PC es la fuente de verdad y hace de servidor local. No hace falta internet ni Supabase.

```bash
cd "Proyecto predeterminado/bodegas"
python3 lan_server.py
# PC:    http://localhost:8787
# Móvil: escanear el QR desde el botón Sincronizar
```

1. Abre la app en la PC con `http://localhost:8787` y espera a que el estado diga **LAN · conectado**. La primera vez la PC sube sus datos al servidor.
2. Pulsa **Sincronizar** y escanea el QR con el móvil, en la misma red WiFi.
3. El móvil abre la app desde la PC, se empareja solo y descarga la copia central. Desde ese momento una venta, un producto, un cliente, un abono o un cambio de tasa hecho en cualquiera de los dos aparece en el otro en 1–2 segundos.
4. Si se cae la WiFi, cada equipo sigue trabajando con su IndexedDB y sincroniza al reconectarse.

Detalles:

- Los datos centrales viven en `.data/bodegas-lan.sqlite3`; el token de emparejamiento en `.data/lan-token`.
- El QR solo empareja: lleva la dirección de la PC y el token. La sincronización real ocurre por la API `/api/push`, `/api/changes` y `/api/snapshot`.
- El servidor escucha en `0.0.0.0:8787` por defecto. Usa `--port`, `--host 127.0.0.1` o `--url http://192.168.1.10:8787` si necesitas cambiarlo.
- En el móvil la app se abre por `http://IP-DE-LA-PC:8787`. Ese contexto no es seguro, así que el service worker no se registra: la app funciona mientras la PC esté encendida. En la PC, al ser `localhost`, sí queda cacheada.
- El botón **Sincronizar** muestra el estado, permite reintentar, ver el QR para otro móvil, recargar los datos desde la PC o desconectar el equipo.
- La sincronización está pensada para una red local de confianza; no expongas el puerto a internet.
- También viajan las **facturas, notas y la configuración fiscal** (razón social, RIF, IVA). La serie y los contadores de numeración son locales de cada equipo y no se sincronizan, para que la PC y el móvil no repitan números.

## Facturación (Providencia SNAT/2026/00093)

La app emite un comprobante denominado **FACTURA** desde el botón **Facturas**. No requiere homologación previa: el módulo cumple los datos y principios de la providencia y deja el flujo normal y el de contingencia listos para probar.

- **Datos del emisor:** razón social, RIF, dirección, teléfono e IVA general (16% por defecto). Se capturan en el alta inicial y se editan en **Negocio** o en **Configuración fiscal**.
- **Receptor:** nombre y apellido, cédula/RIF y dirección. Sin cliente se usa **Consumidor final**; el documento indica “no indicado” cuando falta un dato.
- **Detalle:** producto o servicio, cantidad, unidad, precio, total de línea y marca **(E)** en las operaciones exentas o no gravadas.
- **Totales:** base imponible, IVA discriminado, operaciones exentas, total en Bs, total en divisa y tasa aplicada. Los precios de venta se tratan como **IVA incluido**: se desglosa la base sin cambiar el total cobrado.
- **Numeración:** serie por equipo (por ejemplo **A** en la PC y **B** en el móvil) y consecutivo de 8 dígitos. El número se reserva y el documento se guarda en una sola transacción de IndexedDB; el hub rechaza facturas o notas duplicadas por serie + número.
- **Inalterabilidad:** las facturas no se editan ni se eliminan. Las correcciones se hacen con **nota de crédito** (reduce) o **nota de débito** (aumenta), con motivo, monto, numeración `NC-`/`ND-` y validación de saldo.
- **Integridad:** cada documento encadena el hash del anterior. **Verificar integridad** revisa consecutivos desde 1 y la cadena completa por serie.
- **Impresión/PDF:** **Ver factura** abre el documento y **Imprimir / PDF** abre la ventana de impresión del navegador para imprimir o guardar como PDF.
- **Contingencia:** si falla la luz o el equipo, se emite a mano con el talonario autorizado y luego se registra con fecha/hora, número de talonario, cliente, descripción, monto, IVA y tasa. Usa una serie propia (la serie normal + `C`, por ejemplo `AC`) y su propio consecutivo; el número físico del talonario se guarda aparte.

El módulo no sustituye la asesoría del contador ni la autorización de los talonarios físicos. El plan de contingencia se documenta en la misma pantalla de configuración.

## Estructura

```
bodegas/
├── index.html                  POS (venta, pagos, cierre)
├── serve.py                    Servidor local HTTPS (SSL) y HTTP
├── lan_server.py               Servidor LAN + SQLite + API de sincronización e IA
├── manifest.webmanifest        PWA instalable
├── service-worker.js           Cache offline de la app
├── assets/
│   ├── css/
│   │   ├── app.css             Estilos base, tema claro/oscuro y módulos
│   │   └── shell.css           Barra lateral, topbar y panel de resumen
│   └── js/
│       ├── db.js               IndexedDB: stores, helpers, seed
│       ├── sync.js             Outbox + sincronización LAN/Supabase
│       ├── fiscal.js           Facturación, IVA, numeración, notas e integridad
│       ├── pos.js              Lógica del punto de venta
│       ├── shell.js            Navegación Resumen/Venta y apertura de módulos
│       ├── dashboard.js        Métricas, stock bajo y gráfico de ventas
│       └── vendor/qrcode.js    Generador de QR local (MIT)
├── supabase/
│   ├── schema.sql              Tablas, RLS, vista de stock y RPC de sincronización
│   └── seed.sql                Datos demo
├── capturas/
│   ├── Presentacion-Bodegas.pdf  Deck 16:9 para el cliente
│   ├── generar-pdf.py            Regenera el PDF desde las capturas
│   └── *.png                     Capturas de escritorio y móvil
└── README.md
```

## Modelo de datos (local y remoto)

| Tabla / store | Rol |
|---|---|
| `products` | Catálogo: SKU, nombre, categoría, unidad, `por_peso` (charcutería), `inversion_inicial` (monto del lote), `stock_inicial` (cantidad cargada), `costo` (costo por unidad/kg calculado), precio público, `precio_moneda` (`VES`/`USD`), `stock_minimo` (umbral de alerta) |
| `inventory_movements` / `movements` | Entradas, ventas, ajustes y mermas. **Fuente de verdad del stock** |
| `sales` | Cabecera de venta (total, moneda, tasa, estado, idempotencia) |
| `sale_items` | Líneas de venta (cantidad, precio, costo) |
| `sale_payments` / `payments` | Pagos mixtos por venta |
| `customers` / `receivables` / `abonos` | Fiados y abonos en Bs o USD, cada cuenta con su `tasa_usd` |
| `cash_sessions` | Turnos y cierre de caja |
| `invoices` | Facturas emitidas: emisor, cliente, líneas, base, IVA, exento, total, tasa, pagos, condición, origen (`sistema`/`contingencia`), talonario y hash encadenado |
| `fiscal_notes` | Notas de crédito y débito ligadas a una factura, con motivo, monto, numeración propia y hash |
| `meta` | Tasa BCV, preferencias y configuración fiscal. La serie y los contadores (`fiscal_counter_*`, `fiscal_hash_*`) son locales y se excluyen de la sincronización |
| `outbox` | Operaciones pendientes de sincronizar |

**Regla de oro:** el stock es `sum(movements.cantidad)`. Nunca se escribe un stock final sin movimiento que lo respalde.

## Tasa BCV y precios en dólares

- La tasa se consulta a **dolarapi.com** (`/v1/dolares/oficial`, promedio BCV) al abrir la app si el dato tiene más de 6 horas, y con el botón **BCV**.
- Si no hay red, se usa la última tasa guardada en `meta.rate_usd`. La tasa es de solo lectura; el botón ✎ permite editarla manualmente y al salir vuelve a bloquearse.
- En **Productos → Precio al público** se elige `Bs` o `USD`. El producto guarda el precio en su moneda; el POS lo convierte a bolívares con la tasa vigente al momento de la venta y guarda `tasa_usd` en la venta.
- La **Inversión inicial del lote (Bs)** es el monto total pagado por la carga del producto. Junto con la **cantidad inicial**, la app calcula el costo por unidad o por kg que usa para la ganancia.
- En la lista de productos cada fila muestra la inversión inicial del lote, la cantidad cargada, el costo por unidad/kg, el valor del stock actual y el precio al público. Arriba se muestra el **valor del inventario a costo**.

## Charcutería por peso

- En **Productos** activa **Vender por peso (charcutería)**. El producto queda en `kg`, el precio se interpreta **por kilogramo** y el stock se maneja en kg.
- Al tocar un producto por peso se abre la captura **Pesar**: se escribe el peso en **gramos** o se usan los atajos de 100 g, 250 g, 500 g y 1 kg. El modal muestra en vivo el subtotal en Bs y USD y avisa si el peso supera el stock.
- En el carrito el peso se edita en gramos con `−` / `+` de 100 g. El recibo muestra el peso (`250 g`, `1 kg`) y el precio por kg.
- Los productos que ya tenían unidad `kg` se tratan como venta por peso aunque no tengan la marca.

## Fotos de productos

- En **Productos → Nuevo/Editar producto** hay un bloque de imagen con **Subir imagen** y **Quitar imagen**.
- La app acepta JPG/PNG y **redimensiona a 640 px** con compresión JPEG antes de guardar, para no llenar IndexedDB ni la sincronización.
- La foto se guarda en el campo `imagen` del producto (data URL) y viaja en el mismo payload de `sync_product`.
- Se muestra como miniatura en las tarjetas del POS, en la tabla de **Catálogo** y en las líneas del carrito. Si no hay foto, aparece la inicial del producto como marcador.
- Funciona sin conexión: la imagen queda en IndexedDB y se sincroniza cuando vuelve la red.

## Tema claro y oscuro

- El botón **☀/🌙** al pie de la barra lateral cambia entre tema claro y oscuro al instante; en móvil queda dentro del menú **☰**.
- La primera vez sigue el tema del sistema operativo; después recuerda la elección en `localStorage` (`bodegas-theme`).
- El tema se aplica antes de cargar la hoja de estilos, así que al abrir la app no hay destello blanco.
- Cubre POS, carrito, productos, reportes, fiados, asistente, modales, formularios, avisos y toasts. También ajusta el color de la barra del navegador.

## Asistente

- El botón **Asistente** de la barra lateral abre un chat para preguntar por el negocio en lenguaje natural: stock, precios, ventas, ganancias, fiados, inventario, mermas, clientes y tasa BCV.
- Sin IA configurada, responde con los datos guardados en el equipo (IndexedDB), **sin internet** y sin enviar información a terceros. No es un modelo de lenguaje externo: interpreta palabras clave y consulta productos, ventas, movimientos y cuentas por cobrar.
- Ejemplos: “¿Cuánto queda de arroz?”, “¿Qué está bajo de stock?”, “Ventas de hoy”, “Ganancia del mes”, “¿Quién me debe?”, “¿Cuánto cuesta el jamón?”, “Mermas del mes”, “Inventario” o “Tasa BCV”.
- Entiende “hoy”, “ayer”, “esta semana”, “este mes” y “mes pasado”. Si no reconoce la pregunta, muestra ejemplos y sugerencias en chips.
- La conversación se mantiene mientras la pestaña esté abierta; **Limpiar** vuelve al saludo.

### Conectar un asistente de IA (opcional)

La IA se conecta a través de `lan_server.py` para que la clave nunca llegue al navegador.

1. En la PC: `python3 lan_server.py` y abrir **http://localhost:8787**.
2. **Asistente → IA**.
3. Elegir proveedor (OpenAI, DeepSeek, Google Gemini, Groq u OpenRouter), modelo y pegar la clave.
4. **Probar conexión** y luego **Guardar**.

- La clave se guarda **cifrada** en `.data/ai.json` (permisos `600`). La clave maestra del cifrado vive fuera del proyecto, en `~/.config/bodegas/ai.key` (permisos `600`), así que copiar la carpeta `.data` no basta para leerla. También se puede usar una contraseña propia con `BODEGAS_AI_SECRET` o `--ai-key-file`.
- El navegador nunca recibe la clave: `/api/ai/status` solo devuelve el modelo y los últimos 4 caracteres de la clave. El endpoint `/api/ai/config` solo acepta peticiones desde la propia PC.
- Si la clave no se puede descifrar (por ejemplo, al mover los datos a otro equipo sin la clave maestra), el asistente avisa **IA bloqueada** y pide volver a escribirla; las respuestas locales siguen funcionando.
- También se puede configurar por variables de entorno, sin escribir la clave en disco: `BODEGAS_AI_KEY`, `BODEGAS_AI_MODEL`, `BODEGAS_AI_BASE_URL`.
- Solo viaja un **resumen compacto** del negocio (ventas de hoy y del mes, stock bajo, fiados, más vendidos y tasa BCV); nunca la base completa ni las fotos.
- Si la IA no está configurada, falla o no hay internet, el asistente sigue respondiendo con los datos locales.
- En el móvil la IA funciona automáticamente; la configuración se hace desde la PC.
- El estado se ve arriba del chat: **IA conectada · modelo** (punto verde) o **Respuestas locales · IA sin configurar**.

## Reporte mensual de ganancias

- El botón **Reportes** abre las ganancias por producto del mes. Se puede cambiar de mes con el selector o con `‹` / `›`; el mes actual no permite avanzar al futuro.
- Cada fila muestra cantidad vendida, ventas, costo de lo vendido, ganancia bruta y margen. La fila **Total general** consolida el mes. Se ordena por ganancia, ventas, cantidad o margen.
- **Ganancia bruta = ventas − costo de lo vendido (inversión inicial repartida por unidad/kg).** Usa el costo guardado en cada línea de venta y excluye ventas anuladas. No descuenta mermas ni gastos operativos.
- Los productos por peso muestran la cantidad legible (`400 g`) y se identifican como venta por kg.

## Ajuste de stock y alertas

- En **Productos → Catálogo**, cada fila tiene **Ajustar**. También hay una pestaña **Ajustar stock** con el producto, la cantidad nueva, el motivo (compra/entrada, corrección de conteo, devolución u otro) y una nota.
- El ajuste calcula la diferencia contra el stock actual y la guarda como movimiento (`entrada` si suma, `ajuste` si resta). El stock nunca se sobrescribe: siempre queda el historial.
- En el formulario del producto, **Alertar cuando quede ≤** define el umbral. Si el stock llega a esa cantidad o baja de ella, el producto queda marcado como **Bajo** (o **Agotado** si llega a cero).
- La alerta aparece en una franja arriba del catálogo, en la tabla de productos y en un aviso al cobrar, ajustar o registrar una merma.
- La franja del catálogo se puede tocar para abrir **Productos** y revisar los productos en alerta.

## Fiados y mermas

- **Clientes:** el botón **Clientes** de la barra lateral abre el registro: alta, edición, búsqueda por nombre/cédula/teléfono, dirección y activar/desactivar. No permite desactivar un cliente con deuda pendiente.
- **Fiado:** en la venta elige un cliente, cobra la parte que corresponda y elige `Bs` o `USD` junto a **Fiar saldo restante**. La cuenta por cobrar guarda la moneda y la tasa del momento; si el cliente tiene límite, se valida antes de fiar usando el equivalente en Bs.
- **Abonos:** en **Fiados** ves las cuentas pendientes, el total por cobrar en Bs con referencia USD y puedes abonar en la moneda que pague el cliente. Si paga en una moneda distinta a la de la cuenta, se convierte con la tasa de esa cuenta y el cierre registra el monto real en Bs.
- **Mermas:** en **Productos** hay una sección para registrar rotura, vencimiento, robo hormiga u otro motivo. Siempre genera un movimiento negativo; el stock nunca se sobrescribe.

> El límite de crédito del cliente se expresa en Bs. Las deudas en USD se valoran con la tasa con la que se anotaron, no con la tasa del día.

## Conectar con Supabase

1. Ejecuta `supabase/schema.sql` y luego `supabase/seed.sql` en el SQL Editor.
2. En `assets/js/pos.js`, edita `CONFIG`:

```js
const CONFIG = {
  supabaseUrl: "https://TU-PROYECTO.supabase.co",
  supabaseKey: "TU_ANON_KEY",
};
```

3. La cola `outbox` envía cada operación a su RPC idempotente:

| Entidad | RPC |
|---|---|
| Venta | `sync_sale` |
| Cliente | `sync_customer` |
| Fiado | `sync_receivable` |
| Abono | `sync_abono` |
| Producto | `sync_product` |
| Movimiento (ajuste/merma) | `sync_movement` |

## Interfaz

- **Barra lateral**: logo de la bodega, tasa BCV, chip del usuario y los módulos agrupados en **Operación** (Resumen, Venta, Productos, Clientes, Fiados), **Gestión** (Facturación, Reportes, Negocio, Sincronizar, Asistente) y **Sistema** (Cierre de caja). En pantallas angostas se compacta a iconos con nombre accesible y se abre con **☰**.
- **Resumen**: se abre al iniciar y resume el día con datos reales: vendido hoy y comparación con ayer, ticket promedio, ítems vendidos, por cobrar, facturas del mes y productos activos. Debajo, stock bajo con acceso directo a **Productos** y gráfico de ventas con rangos 7D / 30D / 90D, ejes y tooltip.
- **Venta**: el POS completo vive en su propia vista; se cambia con la barra lateral o con el botón **Ver venta** del mini-carrito. La última vista y el rango del gráfico se recuerdan en el equipo.
- **Escritorio**: catálogo a la izquierda y venta a la derecha. La fila de pagos va en dos líneas (método + monto + agregar, y moneda + referencia) para que no se corte.
- **Móvil**: la barra superior muestra la marca, la tasa cuando hay espacio y un botón **☰** con los módulos; las tarjetas pasan a una columna. Al agregar productos aparece una barra flotante con artículos, total y **Ver venta**.
- **Cobro**: debajo de **Pagado** aparece **Falta por cubrir** en rojo cuando los pagos aún no alcanzan el total. El cliente seleccionado muestra nombre y cédula; con **Consumidor final** no se puede fiar.
- **Productos** abre en **Catálogo** y separa **Ajustar stock**, **Mermas** y **Nuevo/Editar producto** en pestañas. El formulario muestra chips con inversión, costo por unidad/kg, precio y margen, y un bloque para la foto del producto.
- **Asistente** abre un chat con burbujas, sugerencias e input fijo; en móvil ocupa el ancho disponible sin desbordar.
- La tasa BCV se muestra bloqueada; el botón **✎** la habilita para editarla a mano.

## Presentación

- `capturas/Presentacion-Bodegas.pdf`: deck 16:9 con portada, resumen, puesta en marcha, diagrama de flujo, capturas de escritorio, facturación (factura, notas, configuración y contingencia), asistente y móvil.
- `capturas/flujo-venta.png`: diagrama de flujo exportado (la versión editable está en `flujo-venta.html`).
- Regenerar el PDF: `python3 capturas/generar-pdf.py` (no requiere dependencias).

## Roles (SQL)

- **admin**: costos, márgenes, ajustes de inventario, cierre general, reportes.
- **cajero**: cobrar, consultar precios y registrar fiado dentro de límites.

Las políticas RLS viven en `supabase/schema.sql`.

## Próximos pasos

1. Exportación CSV/PDF y reportes operativos (compras, mermas, turnos).
2. Autenticación y roles contra Supabase Auth.
3. Respaldo automático y restauración.
4. Revisión de los datos fiscales con el contador (RIF, series, talonarios y formato de contingencia).
5. Pruebas de un día completo de ventas (criterio de salida de Fase 2).
