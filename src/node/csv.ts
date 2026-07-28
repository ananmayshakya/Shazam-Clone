// Minimal RFC 4180 parser: handles quoted fields, escaped "" quotes, and
// embedded commas/newlines inside quotes. tracks.csv is 260 MB, so fields are
// built by slicing + joining rather than char-by-char `+=`, which is
// quadratic in V8 for long strings and OOMs on a file this size.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  const parts: string[] = [];
  let inQuotes = false;
  let i = 0;
  const len = text.length;
  let fieldStart = 0;

  const endField = (end: number): void => {
    parts.push(text.slice(fieldStart, end));
    row.push(parts.join(""));
    parts.length = 0;
  };

  while (i < len) {
    const c = text.charCodeAt(i);
    if (inQuotes) {
      if (c === 34 /* " */) {
        if (text.charCodeAt(i + 1) === 34) {
          parts.push(text.slice(fieldStart, i), '"');
          i += 2;
          fieldStart = i;
          continue;
        }
        parts.push(text.slice(fieldStart, i));
        inQuotes = false;
        i += 1;
        fieldStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (c === 34 /* " */) {
      fieldStart = i + 1;
      inQuotes = true;
      i += 1;
      continue;
    }
    if (c === 44 /* , */) {
      endField(i);
      i += 1;
      fieldStart = i;
      continue;
    }
    if (c === 10 /* \n */) {
      endField(i);
      rows.push(row);
      row = [];
      i += 1;
      fieldStart = i;
      continue;
    }
    if (c === 13 /* \r */) {
      parts.push(text.slice(fieldStart, i));
      i += 1;
      fieldStart = i;
      continue;
    }
    i += 1;
  }

  if (fieldStart < len || parts.length > 0 || row.length > 0) {
    parts.push(text.slice(fieldStart, len));
    row.push(parts.join(""));
    rows.push(row);
  }

  return rows;
}
