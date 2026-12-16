export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string[]>;
}

/** Parse `--flag value`, `--flag=value`, `--flag`, and positional arguments. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        push(flags, arg.slice(2, eq), arg.slice(eq + 1));
      } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
        push(flags, arg.slice(2), argv[i + 1]!);
        i++;
      } else {
        push(flags, arg.slice(2), 'true');
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

export function one(flags: Map<string, string[]>, key: string): string | undefined {
  return flags.get(key)?.[0];
}

export function all(flags: Map<string, string[]>, key: string): string[] {
  return flags.get(key) ?? [];
}
