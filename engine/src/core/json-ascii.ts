/** Apply Python's ensure_ascii to JSON text, escaping each UTF-16 code unit independently. */
export function escapeJsonAscii(text: string): string {
  let ascii = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    ascii += code < 0x7f ? text.charAt(index) : `\\u${code.toString(16).padStart(4, "0")}`;
  }
  return ascii;
}

export const stringifyJsonAscii = (value: unknown, indent?: number): string =>
  escapeJsonAscii(JSON.stringify(value, null, indent));

export const rowLine = (row: unknown): string => stringifyJsonAscii(row) + "\n";
