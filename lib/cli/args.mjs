export function parseArgs(argv, { flags = [], values = [] } = {}) {
  const allowedFlags = new Set(flags);
  const allowedValues = new Set(values);
  const options = {};
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }

    const separator = argument.indexOf("=");
    const name = separator === -1 ? argument.slice(2) : argument.slice(2, separator);
    if (allowedFlags.has(name)) {
      if (separator !== -1) return { error: `--${name} does not take a value` };
      options[name] = true;
      continue;
    }
    if (allowedValues.has(name)) {
      const value = separator === -1 ? argv[++index] : argument.slice(separator + 1);
      if (!value) return { error: `missing value for --${name}` };
      options[name] = value;
      continue;
    }
    return { error: `unknown option --${name}` };
  }

  return { options, positional };
}
