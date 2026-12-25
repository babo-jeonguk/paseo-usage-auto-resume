import { builtinModules } from "node:module";

// Where a value in a test file comes from, by its import rather than its name.
const literalPath = (node) =>
  node?.type === "Literal" && typeof node.value === "string";

const stringOf = (node) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0].value.cooked
      : undefined;

const staticText = (node) =>
  node.type === "Literal" ? String(node.value) : stringOf(node);

/** The static name of a property that is read (`.todo`, `["todo"]`, `` [`todo`] ``); undefined for any other computed one. */
function propertyName(member) {
  if (member?.type !== "MemberExpression") return undefined;
  if (member.computed) return staticText(member.property);
  return member.property.type === "Identifier"
    ? member.property.name
    : undefined;
}

const keyName = (property) =>
  !property.computed && property.key.type === "Identifier"
    ? property.key.name
    : staticText(property.key);

const builtins = new Set(builtinModules);

/** One spelling for a Node module, without `node:`; one that exists only with the prefix, such as `node:test`, keeps it. */
const moduleName = (source) =>
  source.startsWith("node:") && builtins.has(source.slice(5))
    ? source.slice(5)
    : source;

const globalObjects = new Set(["globalThis", "global"]);

function variableIn(scope, name) {
  for (let at = scope; at; at = at.upper) {
    const variable = at.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

/** The property names that lead to `target` in a destructuring pattern. */
function patternPath(pattern, target) {
  if (pattern === target) return [];
  if (pattern?.type === "AssignmentPattern")
    return patternPath(pattern.left, target);
  if (pattern?.type !== "ObjectPattern") return undefined;
  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const key = keyName(property);
    const rest = patternPath(property.value, target);
    if (rest !== undefined && key !== undefined) return [key, ...rest];
  }
  return undefined;
}

/**
 * The left origin is the same value as the right one, by the modules' own documentation.
 * @typedef {{ module?: string, global?: string, path: string[] }} Origin
 */
/** @type {Array<[Origin, Origin]>} */
const sameValues = [
  [
    { module: "process", path: [] },
    { global: "process", path: [] },
  ],
  [
    { module: "console", path: [] },
    { global: "console", path: [] },
  ],
  ...[
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
  ].map(
    /** @returns {[Origin, Origin]} */ (name) => [
      { module: "timers", path: [name] },
      { global: name, path: [] },
    ]
  ),
  [
    { module: "perf_hooks", path: ["performance"] },
    { global: "performance", path: [] },
  ],
  [
    { module: "timers", path: ["promises"] },
    { module: "timers/promises", path: [] },
  ],
  [
    { module: "fs", path: ["promises"] },
    { module: "fs/promises", path: [] },
  ],
  [
    { module: "assert", path: ["strict"] },
    { module: "assert/strict", path: [] },
  ],
  [
    { module: "assert/strict", path: ["strict"] },
    { module: "assert/strict", path: [] },
  ],
  [
    { module: "module", path: ["Module"] },
    { module: "module", path: [] },
  ],
  [
    { module: "node:test", path: ["test"] },
    { module: "node:test", path: [] },
  ],
  [
    { module: "node:test", path: ["it"] },
    { module: "node:test", path: [] },
  ],
  [
    { module: "vitest", path: ["it"] },
    { module: "vitest", path: ["test"] },
  ],
  [
    { module: "vitest", path: ["chai", "assert"] },
    { module: "vitest", path: ["assert"] },
  ],
  [
    { module: "vitest", path: ["expect", "assert"] },
    { module: "vitest", path: ["assert"] },
  ],
  [
    { module: "@playwright/test", path: ["default"] },
    { module: "@playwright/test", path: ["test"] },
  ],
  [
    { module: "@playwright/test", path: ["test", "expect"] },
    { module: "@playwright/test", path: ["expect"] },
  ],
  // Playwright's `expect.extend(…)` and `expect.configure(…)` return a new expect.
  [
    { module: "@playwright/test", path: ["expect", "extend()"] },
    { module: "@playwright/test", path: ["expect"] },
  ],
  [
    { module: "@playwright/test", path: ["expect", "configure()"] },
    { module: "@playwright/test", path: ["expect"] },
  ],
];

function canonical(origin) {
  for (const [from, to] of sameValues)
    if (
      origin.global === from.global &&
      origin.module === from.module &&
      from.path.length <= origin.path.length &&
      from.path.every((name, i) => name === origin.path[i])
    )
      return canonical({
        ...to,
        path: [...to.path, ...origin.path.slice(from.path.length)],
      });
  return origin;
}

const moduleOrigin = (source) =>
  canonical({ module: moduleName(source), path: [] });

const builtinGlobals = new Set(
  sameValues
    .filter(([from, to]) => from.path.length === 0 && to.global)
    .map(([, to]) => to.global)
);

/** A Node module's default import is the module itself, and a global read through `globalThis` or `global` is that global. */
function extend(origin, name) {
  if (
    origin.global &&
    origin.path.length === 0 &&
    globalObjects.has(origin.global)
  )
    return { global: name, path: [] };
  if (
    origin.path.length === 0 &&
    name === "default" &&
    (builtins.has(origin.module) || builtinGlobals.has(origin.global))
  )
    return origin;
  return canonical({ ...origin, path: [...origin.path, name] });
}

const same = (origin, expected) =>
  origin !== undefined &&
  origin.global === expected.global &&
  origin.module === expected.module &&
  origin.path.length === expected.path.length &&
  origin.path.every((name, i) => name === expected.path[i]);

const madeRequire = { module: "module", path: ["createRequire()"] };

// The result of a call, a tagged template included, is written as the called function's origin with `()`: `test.extend(…)` gives `test.extend()`.
const calledOrigin = (callee) =>
  callee && callee.path.length > 0
    ? canonical({
        ...callee,
        path: [...callee.path.slice(0, -1), `${callee.path.at(-1)}()`],
      })
    : undefined;

/** `{ module, path }` for an imported value, `{ global, path }` for a global, undefined for one that cannot be told: a local, a parameter, a computed name. */
export function originOf(scope, node, depth = 0) {
  if (!node || depth > 30) return undefined;
  switch (node.type) {
    case "ChainExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return originOf(scope, node.expression, depth + 1);
    case "AwaitExpression":
      return originOf(scope, node.argument, depth + 1);
    case "ImportExpression":
      return literalPath(node.source)
        ? moduleOrigin(node.source.value)
        : undefined;
    case "MemberExpression": {
      const name = propertyName(node);
      const base = originOf(scope, node.object, depth + 1);
      return name === undefined || !base ? undefined : extend(base, name);
    }
    case "CallExpression": {
      const loaded = loadOf(scope, node, depth + 1);
      if (loaded) return moduleOrigin(loaded.source);
      return calledOrigin(originOf(scope, node.callee, depth + 1));
    }
    case "TaggedTemplateExpression":
      return calledOrigin(originOf(scope, node.tag, depth + 1));
    case "Identifier": {
      const variable = variableIn(scope, node.name);
      if (!variable) {
        let global = scope;
        while (global.upper) global = global.upper;
        const written = global.through.some(
          (ref) => ref.identifier.name === node.name && ref.isWrite()
        );
        return written ? undefined : { global: node.name, path: [] };
      }
      return originOfVariable(variable, node.name, depth + 1);
    }
    default:
      return undefined;
  }
}

function originOfVariable(variable, name, depth = 0) {
  if (
    !variable ||
    (variable.scope.type === "global" && variable.defs.length === 0)
  ) {
    const written = variable?.references.some((ref) => ref.isWrite());
    return written ? undefined : { global: name, path: [] };
  }
  const def = variable.defs[0];
  // A name without a declaration, such as `arguments`.
  if (!def) return undefined;
  if (def.type === "ImportBinding") {
    const specifier = def.node;
    if (specifier.type === "TSImportEqualsDeclaration") {
      const reference = specifier.moduleReference;
      return reference.type === "TSExternalModuleReference" &&
        literalPath(reference.expression)
        ? moduleOrigin(reference.expression.value)
        : undefined;
    }
    const module = moduleOrigin(def.parent.source.value);
    if (specifier.type === "ImportNamespaceSpecifier") return module;
    return extend(
      module,
      specifier.type === "ImportDefaultSpecifier"
        ? "default"
        : (specifier.imported.name ?? specifier.imported.value)
    );
  }
  if (def.type !== "Variable" || !def.node.init) return undefined;
  if (variable.references.filter((ref) => ref.isWrite()).length > 1)
    return undefined;
  const keys = patternPath(def.node.id, def.name);
  if (keys === undefined) return undefined;
  let origin = originOf(variable.scope, def.node.init, depth + 1);
  for (const key of keys) origin = origin && extend(origin, key);
  return origin;
}

function vitestFunction(origin) {
  if (origin?.module === "vitest" && origin.path.length === 2)
    return origin.path[0] === "vi" ? origin.path[1] : undefined;
  if (origin?.global === "vi" && origin.path.length === 1)
    return origin.path[0];
  return undefined;
}

const vitestLoaders = new Set(["importActual", "importMock"]);

function loaderOf(scope, callee, depth = 0) {
  const origin = originOf(scope, callee, depth);
  const vitest = vitestFunction(origin);
  if (vitestLoaders.has(vitest)) return `vi.${vitest}`;
  if (same(origin, { global: "require", path: [] })) return "require";
  if (same(origin, madeRequire))
    return callee.type === "Identifier" ? callee.name : "createRequire(…)";
  if (same(origin, { global: "process", path: ["getBuiltinModule"] }))
    return "getBuiltinModule";
  return undefined;
}

function loadOf(scope, call, depth = 0) {
  const [first] = call.arguments;
  if (!literalPath(first)) return undefined;
  const loader = loaderOf(scope, call.callee, depth);
  return loader === undefined ? undefined : { source: first.value, loader };
}
