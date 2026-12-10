const JS_SIMPLE_ESCAPES: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "0": "\0",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "/": "/",
};

export function decodeJsString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === "x") {
      const hex = raw.slice(i + 2, i + 4);
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 3;
        continue;
      }
    } else if (next === "u") {
      if (raw[i + 2] === "{") {
        const end = raw.indexOf("}", i + 3);
        const hex = end > 0 ? raw.slice(i + 3, end) : "";
        const codePoint = /^[0-9a-f]{1,6}$/i.test(hex) ? Number.parseInt(hex, 16) : Number.NaN;
        if (Number.isFinite(codePoint) && codePoint <= 0x10ffff) {
          out += String.fromCodePoint(codePoint);
          i = end;
          continue;
        }
      } else {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-f]{4}$/i.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 5;
          continue;
        }
      }
    } else if (next >= "0" && next <= "7") {
      let digits = next;
      for (let k = i + 2; k < raw.length && k < i + 4 && raw[k]! >= "0" && raw[k]! <= "7"; k++) digits += raw[k];
      out += String.fromCharCode(Number.parseInt(digits, 8));
      i += digits.length;
      continue;
    } else if (next === "\r" || next === "\n") {
      if (next === "\r" && raw[i + 2] === "\n") i += 1;
      i += 1;
      continue;
    }
    out += JS_SIMPLE_ESCAPES[next] ?? next;
    i += 1;
  }
  return out;
}
