#!/usr/bin/env python3
"""Genera la presentación PDF de Bodegas a partir de las capturas.

Uso: python3 capturas/generar-pdf.py
Salida: capturas/Presentacion-Bodegas.pdf
"""
import struct
import zlib
from pathlib import Path

BASE = Path(__file__).resolve().parent
OUT = BASE / "Presentacion-Bodegas.pdf"

PAGE_W, PAGE_H = 1280.0, 720.0

INK = (0.059, 0.090, 0.165)
MUTED = (0.392, 0.455, 0.545)
TEAL = (0.059, 0.463, 0.431)
TEAL_DARK = (0.067, 0.369, 0.349)
TEAL_SOFT = (0.941, 0.992, 0.988)
LINE = (0.886, 0.910, 0.941)
BG = (0.973, 0.980, 0.988)
WHITE = (1.0, 1.0, 1.0)
AMBER = (0.706, 0.325, 0.035)

HELV = {
    ' ': 278, '!': 278, '"': 355, '#': 556, '$': 556, '%': 889, '&': 667,
    "'": 191, '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333,
    '.': 278, '/': 278, '0': 556, '1': 556, '2': 556, '3': 556, '4': 556,
    '5': 556, '6': 556, '7': 556, '8': 556, '9': 556, ':': 278, ';': 278,
    '<': 584, '=': 584, '>': 584, '?': 556, '@': 1015, 'A': 667, 'B': 667,
    'C': 722, 'D': 722, 'E': 667, 'F': 611, 'G': 778, 'H': 722, 'I': 278,
    'J': 500, 'K': 667, 'L': 556, 'M': 833, 'N': 722, 'O': 778, 'P': 667,
    'Q': 778, 'R': 722, 'S': 667, 'T': 611, 'U': 722, 'V': 667, 'W': 944,
    'X': 667, 'Y': 667, 'Z': 611, '[': 278, '\\': 278, ']': 278, '^': 469,
    '_': 556, '`': 333, 'a': 556, 'b': 556, 'c': 500, 'd': 556, 'e': 556,
    'f': 278, 'g': 556, 'h': 556, 'i': 222, 'j': 222, 'k': 500, 'l': 222,
    'm': 833, 'n': 556, 'o': 556, 'p': 556, 'q': 556, 'r': 333, 's': 500,
    't': 278, 'u': 556, 'v': 500, 'w': 722, 'x': 500, 'y': 500, 'z': 500,
    '{': 334, '|': 260, '}': 334, '~': 584, '°': 400, '·': 278, '–': 556,
    '—': 1000, '“': 333, '”': 333, '‘': 222, '’': 222, '…': 1000,
}
HELV_BOLD = {
    ' ': 278, '!': 333, '"': 474, '#': 556, '$': 556, '%': 889, '&': 722,
    "'": 238, '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333,
    '.': 278, '/': 278, '0': 556, '1': 556, '2': 556, '3': 556, '4': 556,
    '5': 556, '6': 556, '7': 556, '8': 556, '9': 556, ':': 333, ';': 333,
    '<': 584, '=': 584, '>': 584, '?': 611, '@': 975, 'A': 722, 'B': 722,
    'C': 722, 'D': 722, 'E': 667, 'F': 611, 'G': 778, 'H': 722, 'I': 278,
    'J': 556, 'K': 722, 'L': 611, 'M': 833, 'N': 722, 'O': 778, 'P': 667,
    'Q': 778, 'R': 722, 'S': 667, 'T': 611, 'U': 722, 'V': 667, 'W': 944,
    'X': 667, 'Y': 667, 'Z': 611, '[': 333, '\\': 278, ']': 333, '^': 584,
    '_': 556, '`': 333, 'a': 556, 'b': 611, 'c': 556, 'd': 611, 'e': 556,
    'f': 333, 'g': 611, 'h': 611, 'i': 278, 'j': 278, 'k': 556, 'l': 278,
    'm': 889, 'n': 611, 'o': 611, 'p': 611, 'q': 611, 'r': 389, 's': 556,
    't': 333, 'u': 611, 'v': 556, 'w': 778, 'x': 556, 'y': 556, 'z': 500,
    '{': 389, '|': 280, '}': 389, '~': 584, '°': 400, '·': 278, '–': 556,
    '—': 1000, '“': 333, '”': 333, '‘': 278, '’': 278, '…': 1000,
}
ACCENTS = {
    'á': 'a', 'é': 'e', 'í': 'i', 'ó': 'o', 'ú': 'u', 'ñ': 'n', 'ü': 'u',
    'Á': 'A', 'É': 'E', 'Í': 'I', 'Ó': 'O', 'Ú': 'U', 'Ñ': 'N', 'Ü': 'U',
    '¿': '?', '¡': '!',
}


def text_width(s, size, bold=False, spacing=0.0):
    table = HELV_BOLD if bold else HELV
    total = 0
    for ch in s:
        key = ACCENTS.get(ch, ch)
        total += table.get(key, 556)
    return total / 1000.0 * size + spacing * max(0, len(s) - 1)


def esc(s):
    return s.encode('cp1252', 'replace').replace(b'\\', b'\\\\').replace(b'(', b'\\(').replace(b')', b'\\)')


# ---------------- PNG → raw RGB ----------------
def png_rgb(path):
    data = path.read_bytes()
    assert data[:8] == b'\x89PNG\r\n\x1a\n', path
    pos, idat, w = 8, b'', 0
    while pos < len(data):
        length = struct.unpack('>I', data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        if ctype == b'IHDR':
            w, h, depth, color, comp, filt, inter = struct.unpack('>IIBBBBB', chunk)
            assert depth == 8 and color in (2, 6) and inter == 0, (path, depth, color, inter)
            bpp = 4 if color == 6 else 3
        elif ctype == b'IDAT':
            idat += chunk
        elif ctype == b'IEND':
            break
        pos += 12 + length
    raw = zlib.decompress(idat)
    stride = w * bpp
    out = bytearray(w * h * 3)
    prev = bytearray(stride)
    p = 0
    for y in range(h):
        f = raw[p]
        p += 1
        row = bytearray(raw[p:p + stride])
        p += stride
        if f == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 255
        elif f == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 255
        elif f == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 255
        elif f == 4:
            for i in range(stride):
                a = row[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                row[i] = (row[i] + pr) & 255
        base = y * w * 3
        if bpp == 3:
            out[base:base + w * 3] = row
        else:
            for x in range(w):
                r, g, b, a = row[x * 4:x * 4 + 4]
                if a == 255:
                    out[base + x * 3] = r
                    out[base + x * 3 + 1] = g
                    out[base + x * 3 + 2] = b
                else:
                    inv = 255 - a
                    out[base + x * 3] = (r * a + 255 * inv) // 255
                    out[base + x * 3 + 1] = (g * a + 255 * inv) // 255
                    out[base + x * 3 + 2] = (b * a + 255 * inv) // 255
        prev = row
    return w, h, bytes(out)


class Deck:
    def __init__(self):
        self.objs = [None]
        self.pages = []
        self.images = {}
        self.page_no = 0

    def add(self, body):
        self.objs.append(body)
        return len(self.objs) - 1

    def image(self, path):
        key = str(path)
        if key in self.images:
            return self.images[key]
        w, h, raw = png_rgb(Path(path))
        comp = zlib.compress(raw, 9)
        name = 'Im%d' % (len(self.images) + 1)
        oid = self.add(
            b'<< /Type /XObject /Subtype /Image /Width %d /Height %d '
            b'/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode '
            b'/Length %d >>\nstream\n' % (w, h, len(comp)) + comp + b'\nendstream')
        self.images[key] = (name, oid, w, h)
        return self.images[key]

    def new_page(self):
        self.page_no += 1
        ops = []

        def rect(x, y, w, h, color):
            ops.append('%.3f %.3f %.3f rg %.2f %.2f %.2f %.2f re f' % (*color, x, y, w, h))

        def line(x1, y1, x2, y2, color=LINE, width=1.0):
            ops.append('%.3f %.3f %.3f RG %.2f w %.2f %.2f m %.2f %.2f l S' % (*color, width, x1, y1, x2, y2))

        def text(x, y, s, size=11, bold=False, color=INK, spacing=0.0, align='left'):
            if align != 'left':
                wdt = text_width(s, size, bold, spacing)
                x = x - wdt if align == 'right' else x - wdt / 2.0
            ops.append('BT /%s %.2f Tf %.3f %.3f %.3f rg %.3f Tc %.2f %.2f Td (%s) Tj ET'
                       % ('F2' if bold else 'F1', size, *color, spacing, x, y, esc(s).decode('latin-1')))

        def img(name, x, y, w, h):
            ops.append('q %.2f 0 0 %.2f %.2f %.2f cm /%s Do Q' % (w, h, x, y, name))

        def clip(x, y, w, h):
            ops.append('q %.2f %.2f %.2f %.2f re W n' % (x, y, w, h))

        def unclip():
            ops.append('Q')

        page = {
            'rect': rect, 'line': line, 'text': text, 'img': img,
            'clip': clip, 'unclip': unclip,
            'ops': ops, 'xobj': [], 'no': self.page_no,
        }
        self.pages.append(page)
        return page

    def footer(self, page, label=''):
        page['line'](60, 42, 1220, 42)
        page['text'](60, 26, 'Bodegas · MVP funcional', 9, color=MUTED)
        page['text'](1220, 26, label or 'Diciembre 2026', 9, color=MUTED, align='right')
        page['text'](1220, 700, '%02d' % page['no'], 9, bold=True, color=(0.62, 0.66, 0.72), align='right')

    def write(self):
        # fonts
        f1 = self.add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
        f2 = self.add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
        pages_id = self.add(b'PLACEHOLDER')
        page_ids = []
        for page in self.pages:
            content = zlib.compress('\n'.join(page['ops']).encode('latin-1'), 9)
            cid = self.add(b'<< /Length %d /Filter /FlateDecode >>\nstream\n' % len(content)
                           + content + b'\nendstream')
            xo = ''
            if page['xobj']:
                xo = ' /XObject << ' + ' '.join('/%s %d 0 R' % (n, i) for n, i in page['xobj']) + ' >>'
            pid = self.add(
                ('<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %d %d] '
                 '/Resources << /Font << /F1 %d 0 R /F2 %d 0 R >>%s >> /Contents %d 0 R >>'
                 % (pages_id, PAGE_W, PAGE_H, f1, f2, xo, cid)).encode())
            page_ids.append(pid)
        self.objs[pages_id] = ('<< /Type /Pages /Kids [%s] /Count %d >>'
                                   % (' '.join('%d 0 R' % i for i in page_ids), len(page_ids))).encode()
        catalog = self.add(('<< /Type /Catalog /Pages %d 0 R >>' % pages_id).encode())

        def pdf_string(s):
            return '<FEFF' + s.encode('utf-16-be').hex().upper() + '>'

        info = self.add((
            '<< /Title %s /Author %s /Subject %s /Creator (Bodegas) /Producer (Bodegas) >>'
            % (pdf_string('Software de Bodegas · Presentación'),
               pdf_string('Bodegas'),
               pdf_string('Punto de venta e inventario offline-first'))
        ).encode())

        buf = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
        offsets = [0] * len(self.objs)
        for i in range(1, len(self.objs)):
            offsets[i] = len(buf)
            buf += ('%d 0 obj\n' % i).encode() + self.objs[i] + b'\nendobj\n'
        xref = len(buf)
        buf += ('xref\n0 %d\n' % len(self.objs)).encode()
        buf += b'0000000000 65535 f \n'
        for i in range(1, len(self.objs)):
            buf += ('%010d 00000 n \n' % offsets[i]).encode()
        buf += ('trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n'
                % (len(self.objs), catalog, info, xref)).encode()
        OUT.write_bytes(buf)


def build():
    d = Deck()

    # ---------- 1. Portada ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    p['rect'](0, PAGE_H - 6, PAGE_W, 6, TEAL)
    p['rect'](80, 600, 46, 46, TEAL)
    p['text'](103, 616, 'B', 22, bold=True, color=WHITE, align='center')
    p['text'](140, 618, 'Bodegas', 19, bold=True)
    p['text'](140, 602, 'Punto de venta e inventario', 10, color=MUTED)

    p['rect'](1000, 610, 200, 28, WHITE)
    p['line'](1000, 610, 1200, 610, LINE)
    p['line'](1000, 638, 1200, 638, LINE)
    p['rect'](1020, 621, 7, 7, TEAL)
    p['text'](1034, 620, 'MVP funcional', 9.5, bold=True, color=TEAL_DARK)

    p['text'](80, 520, 'POS · INVENTARIO · FIADOS · OFFLINE-FIRST', 11, bold=True, color=TEAL, spacing=2.2)
    p['text'](80, 448, 'Software de Bodegas', 56, bold=True)
    p['text'](80, 404, 'Punto de venta e inventario que sigue vendiendo sin internet.', 19, color=(0.28, 0.33, 0.41))
    p['rect'](80, 372, 84, 4, TEAL)

    # Franja con la vista real del POS
    p['rect'](72, 142, 1136, 206, WHITE)
    p['line'](72, 142, 1208, 142, LINE)
    p['line'](72, 348, 1208, 348, LINE)
    p['line'](72, 142, 72, 348, LINE)
    p['line'](1208, 142, 1208, 348, LINE)
    name, oid, w, h = d.image(BASE / '01-pos-venta.png')
    p['xobj'].append((name, oid))
    p['clip'](80, 150, 1120, 190)
    p['img'](name, 80, 340 - 1120 * h / w, 1120, 1120 * h / w)
    p['unclip']()

    p['line'](80, 120, 1200, 120)
    p['text'](80, 96, 'Capturas de la versión actual', 10, color=MUTED)
    p['text'](1200, 96, 'Diciembre 2026', 10, color=MUTED, align='right')

    # ---------- 2. Qué incluye ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    p['rect'](0, PAGE_H - 5, PAGE_W, 5, TEAL)
    p['text'](80, 672, 'EL SISTEMA', 10, bold=True, color=TEAL, spacing=2.0)
    p['text'](80, 636, 'Todo lo del día a día, en una sola pantalla', 30, bold=True)
    p['text'](80, 608, 'Pensado para bodegas que cobran rápido y necesitan saber qué queda.', 12.5, color=MUTED)

    cards = [
        ('POS rápido', 'Búsqueda por nombre, código o categoría. Carrito y cobro en segundos.'),
        ('Precios en Bs y USD', 'Tasa BCV automática. Se anota en una moneda y se cobra a la tasa del día.'),
        ('Stock por movimientos', 'Venta, merma o ajuste dejan un movimiento. El stock se calcula, no se sobrescribe.'),
        ('Charcutería por peso', 'Peso en gramos, atajos de 100 g a 1 kg y precio por kilogramo.'),
        ('Fiados con límite', 'Cliente con nombre y cédula, cuentas por cobrar y abonos en ambas monedas.'),
        ('Cierre y ganancias', 'Cuadre del día y reporte mensual de ganancias por producto.'),
    ]
    for i, (title, body) in enumerate(cards):
        col, row = i % 3, i // 3
        x = 80 + col * 380
        y = 410 - row * 180
        p['rect'](x, y, 360, 160, WHITE)
        p['line'](x, y, x + 360, y, LINE)
        p['line'](x, y + 160, x + 360, y + 160, LINE)
        p['line'](x, y, x, y + 160, LINE)
        p['line'](x + 360, y, x + 360, y + 160, LINE)
        p['rect'](x + 22, y + 126, 10, 10, TEAL)
        p['text'](x + 22, y + 98, title, 15, bold=True)
        words, lines, cur = body.split(' '), [], ''
        for word in words:
            trial = (cur + ' ' + word).strip()
            if text_width(trial, 10.5) > 310:
                lines.append(cur)
                cur = word
            else:
                cur = trial
        lines.append(cur)
        for j, ln in enumerate(lines):
            p['text'](x + 22, y + 74 - j * 16, ln, 10.5, color=MUTED)

    p['rect'](80, 105, 1120, 70, TEAL_SOFT)
    p['rect'](80, 105, 4, 70, TEAL)
    p['text'](104, 142, 'Offline-first', 12, bold=True, color=TEAL_DARK)
    p['text'](104, 122, 'Si se cae el internet, la caja sigue vendiendo y sincroniza al volver la red.', 11, color=TEAL_DARK)

    d.footer(p)

    # ---------- 3. Primera ejecución ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    p['rect'](0, PAGE_H - 5, PAGE_W, 5, TEAL)
    p['text'](80, 672, 'PUESTA EN MARCHA', 10, bold=True, color=TEAL, spacing=2.0)
    p['text'](80, 636, 'El negocio listo antes de la primera venta', 30, bold=True)
    p['text'](80, 608, 'Al abrir la app por primera vez, un asistente pide los datos y bloquea el cobro hasta guardarlos.', 12.5, color=MUTED)

    setup_cards = [
        ('1', 'Identidad', ['Razón social, RIF, dirección y', 'teléfono. Son los datos que', 'aparecen en la factura.']),
        ('2', 'Facturación', ['IVA general, serie del equipo y', 'plan de contingencia para operar', 'con o sin luz.']),
        ('3', 'Revisión', ['Catálogo y clientes de ejemplo', 'listos para ajustar antes de la', 'primera venta.']),
    ]
    for i, (num, title, lines) in enumerate(setup_cards):
        x = 80 + i * 380
        y = 380
        p['rect'](x, y, 360, 180, WHITE)
        p['line'](x, y, x + 360, y, LINE)
        p['line'](x, y + 180, x + 360, y + 180, LINE)
        p['line'](x, y, x, y + 180, LINE)
        p['line'](x + 360, y, x + 360, y + 180, LINE)
        p['rect'](x + 22, y + 126, 32, 32, TEAL_SOFT)
        p['text'](x + 38, y + 135, num, 15, bold=True, color=TEAL_DARK, align='center')
        p['text'](x + 70, y + 141, title, 16, bold=True)
        for j, ln in enumerate(lines):
            p['text'](x + 22, y + 100 - j * 18, ln, 10.5, color=MUTED)

    p['rect'](80, 150, 1120, 100, TEAL_SOFT)
    p['rect'](80, 150, 4, 100, TEAL)
    p['text'](104, 214, 'Obligatorio una vez, editable siempre', 13, bold=True, color=TEAL_DARK)
    p['text'](104, 190, 'El cobro queda bloqueado hasta completar el alta. Después se cambia desde Negocio y las facturas ya emitidas no se modifican.', 11, color=TEAL_DARK)
    p['text'](104, 170, 'La serie y la numeración siguen siendo locales de cada equipo para no repetir números al sincronizar.', 11, color=TEAL_DARK)

    d.footer(p)

    # ---------- 4. Diagrama ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    name, oid, w, h = d.image(BASE / 'flujo-venta.png')
    p['xobj'].append((name, oid))
    p['img'](name, 64, 36, 1152, 648)

    # ---------- 5-16. Capturas escritorio ----------
    shots = [
        ('01-pos-venta.png', 'POS', 'Venta en curso',
         'Productos, peso, cliente y pagos mixtos en bolívares y divisas.'),
        ('02-productos-catalogo.png', 'INVENTARIO', 'Catálogo de productos',
         'Inversión del lote, costo por unidad, stock actual y alertas de reposición.'),
        ('03-producto-formulario.png', 'INVENTARIO', 'Alta y edición',
         'Vista previa de inversión, costo por unidad, precio al público y margen.'),
        ('04-recibo-venta.png', 'VENTA', 'Recibo registrado',
         'Detalle de la venta, totales en bolívares y referencia en divisas.'),
        ('12-facturacion.png', 'FACTURACIÓN', 'Facturas y trazabilidad',
         'Facturado del mes, IVA, exento (E), estado de cada factura y verificación de integridad.'),
        ('13b-factura-impresa.png', 'FACTURA', 'Documento conforme',
         'RIF de emisor y receptor, base imponible, IVA 16% discriminado, exento (E), total Bs/USD y hash.'),
        ('14-notas.png', 'NOTAS', 'Correcciones sin borrar',
         'Notas de crédito y débito con numeración propia; la factura original se conserva.'),
        ('15-configuracion-fiscal.png', 'CONFIGURACIÓN', 'Datos fiscales del negocio',
         'Razón social, RIF, IVA, serie del equipo (A en PC, B en móvil) y plan de contingencia.'),
        ('16-factura-contingencia.png', 'CONTINGENCIA', 'Talonario físico al día',
         'Facturas del talonario con serie y consecutivo propios, listas para el PDF del día siguiente.'),
        ('05-reportes.png', 'REPORTES', 'Ganancias por producto',
         'Ventas, costo de lo vendido, ganancia bruta y margen del mes.'),
        ('06-fiados.png', 'FIADOS', 'Cuentas por cobrar',
         'Saldo por cliente y abonos en bolívares o divisas, conservando la tasa.'),
        ('07-cierre-caja.png', 'CIERRE', 'Cierre del día',
         'Ventas por método de pago, fiados y cuadre de caja.'),
    ]
    for filename, kicker, title, caption in shots:
        p = d.new_page()
        p['rect'](0, 0, PAGE_W, PAGE_H, BG)
        p['rect'](0, PAGE_H - 5, PAGE_W, 5, TEAL)
        p['text'](120, 694, kicker, 9.5, bold=True, color=TEAL, spacing=2.0)
        p['text'](120, 668, title, 21, bold=True)
        p['text'](120, 650, caption, 10.5, color=MUTED)
        name, oid, w, h = d.image(BASE / filename)
        p['xobj'].append((name, oid))
        p['img'](name, 120, 52, 1040, 1040 * h / w)
        d.footer(p, 'Bodegas · Capturas')

    # ---------- 17. Asistente ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    p['rect'](0, PAGE_H - 5, PAGE_W, 5, TEAL)
    p['text'](120, 694, 'ASISTENTE', 9.5, bold=True, color=TEAL, spacing=2.0)
    p['text'](120, 668, 'Preguntas en lenguaje natural', 21, bold=True)
    p['text'](120, 650, 'Stock, ventas, fiados y ganancias respondidos con los datos locales, sin internet.', 10.5, color=MUTED)
    name, oid, w, h = d.image(BASE / '11-asistente.png')
    p['xobj'].append((name, oid))
    p['img'](name, 120, 52, 1040, 1040 * h / w)
    d.footer(p, 'Bodegas · Asistente')

    # ---------- 18. Móvil ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    p['rect'](0, PAGE_H - 5, PAGE_W, 5, TEAL)
    p['text'](80, 694, 'MÓVIL', 9.5, bold=True, color=TEAL, spacing=2.0)
    p['text'](80, 666, 'Bodegas en el teléfono', 23, bold=True)
    p['text'](80, 646, 'La misma caja, adaptada para vender de pie en el mostrador.', 11, color=MUTED)
    mobiles = [
        ('08-movil-pos.png', 'POS', 'Tarjetas a dos columnas'),
        ('09-movil-menu.png', 'Menú', 'Accesos en un toque'),
        ('10-movil-carrito.png', 'Carrito', 'Total y saldo pendiente'),
    ]
    start_x, gap, iw, ih = 80, 44, 344, 560
    for i, (filename, label, sub) in enumerate(mobiles):
        x = start_x + i * (iw + gap)
        p['rect'](x - 8, 68, iw + 16, ih + 16, WHITE)
        p['line'](x - 8, 68, x + iw + 8, 68, LINE)
        p['line'](x - 8, 68 + ih + 16, x + iw + 8, 68 + ih + 16, LINE)
        p['line'](x - 8, 68, x - 8, 68 + ih + 16, LINE)
        p['line'](x + iw + 8, 68, x + iw + 8, 68 + ih + 16, LINE)
        name, oid, w, h = d.image(BASE / filename)
        p['xobj'].append((name, oid))
        p['img'](name, x, 76, iw, ih)
        p['text'](x, 52, label, 11, bold=True, color=TEAL_DARK)
        p['text'](x + 58, 52, sub, 10.5, color=MUTED)
    d.footer(p, 'Bodegas · Móvil')

    # ---------- 19. Cierre ----------
    p = d.new_page()
    p['rect'](0, 0, PAGE_W, PAGE_H, BG)
    p['rect'](0, PAGE_H - 6, PAGE_W, 6, TEAL)
    p['text'](80, 640, 'SIGUIENTE PASO', 10, bold=True, color=TEAL, spacing=2.0)
    p['text'](80, 598, 'Listo para un piloto en mostrador', 34, bold=True)
    p['text'](80, 570, 'El MVP cubre el ciclo completo: vender, descontar stock, fiar y cerrar.', 12.5, color=MUTED)

    checks = [
        'Venta, inventario, fiados y cierre probados en escritorio y móvil.',
        'Funciona sin internet y sincroniza al volver la red.',
        'El stock se calcula por movimientos; nunca se sobrescribe.',
        'Asistente local que responde stock, ventas y deudas sin internet.',
        'Tasa BCV automática con respaldo de tasa manual.',
        'Precios en bolívares o divisas, cobrados a la tasa del día.',
    ]
    for i, item in enumerate(checks):
        y = 490 - i * 46
        p['rect'](80, y - 2, 20, 20, TEAL_SOFT)
        p['line'](80, y - 2, 100, y - 2, (0.60, 0.90, 0.85))
        p['line'](80, y + 18, 100, y + 18, (0.60, 0.90, 0.85))
        p['line'](80, y - 2, 80, y + 18, (0.60, 0.90, 0.85))
        p['line'](100, y - 2, 100, y + 18, (0.60, 0.90, 0.85))
        p['line'](85, y + 8, 89, y + 4, TEAL_DARK, 2.2)
        p['line'](89, y + 4, 96, y + 13, TEAL_DARK, 2.2)
        p['text'](116, y + 3, item, 11.5, color=(0.20, 0.25, 0.33))

    p['rect'](800, 220, 400, 340, WHITE)
    p['line'](800, 220, 1200, 220, LINE)
    p['line'](800, 560, 1200, 560, LINE)
    p['line'](800, 220, 800, 560, LINE)
    p['line'](1200, 220, 1200, 560, LINE)
    p['text'](828, 522, 'Piloto sugerido', 16, bold=True)
    p['text'](828, 500, 'Una semana con datos reales.', 10.5, color=MUTED)
    steps = [
        ('1', 'Cargar el catálogo', 'Productos, precios, stock e inversión del lote.'),
        ('2', 'Vender y fiar', 'Usar el POS en el mostrador durante una semana.'),
        ('3', 'Revisar el cierre', 'Comparar caja, stock y ganancias contra la libreta.'),
    ]
    for i, (num, title, body) in enumerate(steps):
        y = 440 - i * 82
        p['rect'](828, y, 26, 26, TEAL)
        p['text'](841, y + 8, num, 12, bold=True, color=WHITE, align='center')
        p['text'](868, y + 14, title, 12, bold=True)
        p['text'](868, y - 2, body, 10, color=MUTED)

    p['line'](80, 120, 1200, 120)
    p['text'](80, 96, 'Bodegas · MVP funcional', 10, color=MUTED)
    p['text'](1200, 96, 'Documento de presentación', 10, color=MUTED, align='right')

    d.write()
    print('PDF:', OUT, OUT.stat().st_size, 'bytes')


if __name__ == '__main__':
    build()
