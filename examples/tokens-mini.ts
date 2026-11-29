// A calculator over a token list. The tokenizer branches on the input; the
// parser branches on token kinds, values the program picked, so no branch
// condition of the input leads from one parser path to another.
type Kind = "num" | "add" | "mul" | "open" | "close" | "let" | "other";

interface Token {
  kind: Kind;
  value: number;
}

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src.charAt(i);
    let kind: Kind;
    let value = 0;
    if (c === " ") continue;
    if (c >= "0" && c <= "9") {
      kind = "num";
      value = c.charCodeAt(0) - 48;
    } else if (c === "+") kind = "add";
    else if (c === "*") kind = "mul";
    else if (c === "(") kind = "open";
    else if (c === ")") kind = "close";
    else if (c === "l" && src.charAt(i + 1) === "e" && src.charAt(i + 2) === "t") {
      kind = "let";
      i += 2;
    } else kind = "other";
    out.push({ kind, value });
  }
  return out;
}

export function evaluate(src: string): number {
  const tokens = tokenize(src);
  let pos = 0;
  let depth = 0;
  const peek = (): Kind | undefined => tokens[pos]?.kind;

  function atom(): number {
    const t = tokens[pos++];
    if (!t) return 0;
    if (t.kind === "num") return t.value;
    if (t.kind === "open") {
      depth++;
      const v = sum();
      if (peek() === "close") pos++;
      depth--;
      return v;
    }
    if (t.kind === "let") {
      // planted: a binding inside two parentheses is not handled
      if (depth >= 2) throw new Error("planted: nested let");
      return sum();
    }
    return 0;
  }

  function product(): number {
    let v = atom();
    while (peek() === "mul") {
      pos++;
      v *= atom();
    }
    return v;
  }

  function sum(): number {
    let v = product();
    while (peek() === "add") {
      pos++;
      v += product();
    }
    return v;
  }

  return sum();
}
