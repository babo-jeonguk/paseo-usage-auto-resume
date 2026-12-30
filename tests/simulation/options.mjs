import assert from "node:assert/strict";

// All options are checked before any is used, so a mistyped one fails before a run starts.
export function readOptions(args, { values, flags = [] }) {
  const given = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const name = args[i];
    if (flags.includes(name)) {
      given.set(name, true);
      continue;
    }
    assert(values.includes(name), `Unknown option: ${name}`);
    i += 1;
    assert(args[i] && !args[i].startsWith("--"), `Missing value: ${name}`);
    given.set(name, args[i]);
  }
  return (name, fallback) => given.get(name) ?? fallback;
}
