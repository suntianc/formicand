import { Parser } from "acorn";
import jsx from "acorn-jsx";

const parser = Parser.extend(jsx({ allowNamespaces: false }));

// Transform only JSX nodes. JS expressions, comments, strings and templates
// are parsed as JS, and the resulting program runs only in the guest VM.
export function compileJsx(source) {
  if (source.length > 32768) throw new Error("JSX 源码过长");
  const program = parser.parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true
  });
  const code = (node) => {
    let at = node.start;
    let result = "";
    const walk = (part) => {
      if (!part?.type) return;
      if (part.type === "ImportExpression") throw new Error("不支持导入模块");
      if (part.type === "JSXElement" || part.type === "JSXFragment") {
        result += source.slice(at, part.start) + element(part);
        at = part.end;
        return;
      }
      for (const value of Object.values(part)) {
        if (Array.isArray(value)) value.forEach(walk);
        else if (typeof value === "object") walk(value);
      }
    };
    walk(node);
    return result + source.slice(at, node.end);
  };
  const attribute = (attr) => {
    if (attr.type === "JSXSpreadAttribute") return "...(" + code(attr.argument) + ")";
    const value = attr.value;
    const expr =
      value == null
        ? "true"
        : value.type === "Literal"
          ? JSON.stringify(value.value)
          : value.type === "JSXExpressionContainer"
            ? code(value.expression)
            : element(value);
    return "[" + JSON.stringify(attr.name.name) + "]:(" + expr + ")";
  };
  const child = (part) => {
    if (part.type === "JSXText") {
      const text = part.value.replace(/^\s*\n\s*|\s*\n\s*$/g, "").replace(/\s*\n\s*/g, " ");
      return text ? JSON.stringify(text) : null;
    }
    if (part.type === "JSXExpressionContainer")
      return part.expression.type === "JSXEmptyExpression" ? null : "(" + code(part.expression) + ")";
    return element(part);
  };
  const element = (part) => {
    const children = part.children.map(child).filter(Boolean);
    if (part.type === "JSXFragment") return "[" + children.join(",") + "]";
    const { name, attributes } = part.openingElement;
    if (name.type !== "JSXIdentifier") throw new Error("组件名须为标识符");
    const tag = /^[A-Z]/.test(name.name) ? name.name : JSON.stringify(name.name);
    return (
      "__queenNode(" +
      [tag, "{" + attributes.map(attribute).join(",") + "}", part.start, ...children].join(",") +
      ")"
    );
  };
  const last = program.body.at(-1);
  if (last?.type === "ExpressionStatement" && last.expression.type.startsWith("JSX")) {
    const before = code({ ...program, end: last.start, body: program.body.slice(0, -1) });
    return before + "return " + code(last.expression) + ";";
  }
  const body = code(program);
  if (
    !program.body.some((part) => part.type === "ReturnStatement") &&
    program.body.some((part) => part.type === "FunctionDeclaration" && part.id?.name === "App")
  )
    return body + "\nreturn __queenNode(App, {});";
  return body;
}
