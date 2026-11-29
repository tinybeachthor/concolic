// A planted bug behind a parser that branches on token kinds. Only the
// tokenizer's branches depend on the input directly: the kinds are constants it
// picks, so the parser's branches are on concrete values.

const NUM = 1;
const OPEN = 2;
const CLOSE = 3;
const COMMA = 4;
const END = 5;

function tokenize(src: string): number[] | undefined {
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 40) out.push(OPEN);
    else if (c === 41) out.push(CLOSE);
    else if (c === 44) out.push(COMMA);
    else if (c >= 48 && c <= 57) out.push(NUM);
    else if (c !== 32) return undefined;
  }
  out.push(END);
  return out;
}

/** expr := NUM | "(" [expr ("," expr)*] ")" */
export function parseList(src: string): string {
  const toks = tokenize(src);
  if (!toks) return "bad character";
  let pos = 0;
  const expr = (depth: number): boolean => {
    const kind = toks[pos++];
    if (kind === NUM) return true;
    if (kind !== OPEN) return false;
    let items = 0;
    if (toks[pos] !== CLOSE) {
      for (;;) {
        if (!expr(depth + 1)) return false;
        items++;
        if (toks[pos] !== COMMA) break;
        pos++;
      }
    }
    if (toks[pos++] !== CLOSE) return false;
    if (depth === 1 && items === 2) throw new Error("planted: a nested pair");
    return true;
  };
  return expr(0) && toks[pos] === END ? "ok" : "syntax error";
}
