import { ColumnSpec } from './api.service';

/**
 * Parser fuer das Text-Format, das Excel/LibreOffice/Google Sheets in die
 * Zwischenablage legt: Tab-getrennte Spalten, CRLF-getrennte Zeilen,
 * Felder mit Tab/Zeilenumbruch/Anfuehrungszeichen in "..." mit "" als Escape.
 */
export function parseTsv(text: string): string[][] {
  if (!text) return [];
  let rows: string[][];
  if (text.indexOf('"') === -1) {
    // schneller Pfad: keine Quotes -> einfaches Split
    const lines = text.split(/\r\n|\n|\r/);
    rows = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) rows[i] = lines[i].split('\t');
  } else {
    rows = [];
    let row: string[] = [];
    let field = '';
    let i = 0;
    const n = text.length;
    let atFieldStart = true;
    while (i < n) {
      const ch = text[i];
      if (atFieldStart && ch === '"') {
        // quoted field
        i++;
        while (i < n) {
          const c = text[i];
          if (c === '"') {
            if (text[i + 1] === '"') {
              field += '"';
              i += 2;
              continue;
            }
            i++;
            break;
          }
          field += c;
          i++;
        }
        atFieldStart = false;
        continue;
      }
      if (ch === '\t') {
        row.push(field);
        field = '';
        atFieldStart = true;
        i++;
      } else if (ch === '\r' || ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        atFieldStart = true;
        i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      } else {
        field += ch;
        atFieldStart = false;
        i++;
      }
    }
    row.push(field);
    rows.push(row);
  }
  // Excel haengt einen abschliessenden Zeilenumbruch an -> letzte leere Zeile entfernen
  const last = rows[rows.length - 1];
  if (rows.length > 0 && last.length === 1 && last[0] === '') rows.pop();
  return rows;
}

const FIRST = ['Anna', 'Ben', 'Clara', 'David', 'Emma', 'Felix', 'Greta', 'Hannes', 'Ida', 'Jonas'];
const LAST = ['Mueller', 'Schmidt', 'Weber', 'Meyer', 'Wagner', 'Becker', 'Koch', 'Wolf'];

/**
 * Erzeugt einen Excel-artigen TSV-Block (deutsches Zahlen-/Datumsformat, WAHR/FALSCH),
 * passend zu den Zielspalten ab `columns[0]`.
 */
export function generateExcelTsv(columns: ColumnSpec[], rows: number, tag: string): string {
  const nf = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines: string[] = new Array(rows);
  for (let r = 0; r < rows; r++) {
    const cells: string[] = new Array(columns.length);
    for (let c = 0; c < columns.length; c++) {
      const col = columns[c];
      const x = (r * 31 + c * 17) % 997;
      switch (col.type) {
        case 'text':
          cells[c] = col.base === 'Name' ? `${FIRST[x % FIRST.length]} ${LAST[(x >> 2) % LAST.length]} ${tag}` : `${tag}-${r + 1}`;
          break;
        case 'category':
          cells[c] = col.values?.[x % (col.values?.length || 1)] ?? '';
          break;
        case 'int':
          cells[c] = String(x * 7);
          break;
        case 'float':
          cells[c] = nf.format(x * 13.37);
          break;
        case 'date': {
          const d = new Date(Date.UTC(2024, 0, 1 + (x % 365)));
          cells[c] = `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
          break;
        }
        case 'bool':
          cells[c] = x % 2 ? 'WAHR' : 'FALSCH';
          break;
      }
    }
    lines[r] = cells.join('\t');
  }
  return lines.join('\r\n') + '\r\n';
}
