import fs from 'fs';
import path from 'path';
import { TConfig, TPlugin } from '../types';
import { parseEnvFile } from './env';
import { SlotConfig, slotConfigSchema } from './schema';

export const DEFAULT_SLOTS_DIR = '/srv/squad/slots';
export const SLOT_CONFIG_FILE = 'rnsquadjs.json';
export const COMMON_ENV_FILE = 'common.env';

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface LoadSlotConfigsOptions {
  /** Defaults to `$RNSQUADJS_SLOTS_DIR`, then `/srv/squad/slots`. */
  slotsDir?: string;
  /** Defaults to `$CREDENTIALS_DIRECTORY`; without it no variable resolves. */
  credentialsDir?: string;
}

export interface LoadSlotConfigsResult {
  slotsDir: string;
  /** Valid slots, in slot order. */
  configs: TConfig[];
  /** One line per problem; never contains a configured or secret value. */
  errors: string[];
}

export interface CheckConfigsResult {
  ok: boolean;
  lines: string[];
}

type JsonPath = (string | number)[];

const formatPath = (jsonPath: JsonPath): string =>
  jsonPath.length === 0
    ? '(root)'
    : jsonPath
        .map((segment, i) =>
          typeof segment === 'number'
            ? `[${segment}]`
            : i === 0
              ? segment
              : `.${segment}`,
        )
        .join('');

const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? 'unknown error';

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException)?.code === 'ENOENT';

const readEnvFile = (
  credentialsDir: string | undefined,
  name: string,
  errors: string[],
): Record<string, string> => {
  if (!credentialsDir) return {};
  try {
    return parseEnvFile(
      fs.readFileSync(path.join(credentialsDir, name), 'utf-8'),
    );
  } catch (error) {
    if (!isMissing(error)) {
      errors.push(`credentials: cannot read ${name} (${errorCode(error)})`);
    }
    return {};
  }
};

// JSON.parse messages may quote a fragment of the input, which can hold a
// literal secret, so only the location is kept.
const jsonErrorLocation = (error: unknown): string => {
  const message = error instanceof Error ? error.message : '';
  const lineColumn = /line (\d+) column (\d+)/.exec(message);
  if (lineColumn) return ` at line ${lineColumn[1]} column ${lineColumn[2]}`;
  const position = /position (\d+)/.exec(message);
  if (position) return ` at position ${position[1]}`;
  return '';
};

const expandVariables = (
  input: unknown,
  vars: Record<string, string>,
  unresolved: string[],
  jsonPath: JsonPath = [],
): unknown => {
  if (typeof input === 'string') {
    return input.replace(VARIABLE, (match, name: string) => {
      if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
      unresolved.push(
        `${formatPath(jsonPath)}: unresolved variable \${${name}}`,
      );
      return match;
    });
  }
  if (Array.isArray(input)) {
    return input.map((item, i) =>
      expandVariables(item, vars, unresolved, [...jsonPath, i]),
    );
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      out[key] = expandVariables(value, vars, unresolved, [...jsonPath, key]);
    }
    return out;
  }
  return input;
};

const listSlots = (slotsDir: string, errors: string[]): string[] => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(slotsDir, { withFileTypes: true });
  } catch (error) {
    errors.push(
      `cannot read slots directory ${slotsDir} (${errorCode(error)})`,
    );
    return [];
  }

  const slots: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      slots.push(entry.name);
    } else if (entry.isSymbolicLink()) {
      try {
        if (fs.statSync(path.join(slotsDir, entry.name)).isDirectory()) {
          slots.push(entry.name);
        }
      } catch (error) {
        errors.push(
          `slot ${entry.name}: link target is unreachable (${errorCode(error)})`,
        );
      }
    }
  }

  return slots.sort((a, b) =>
    a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }),
  );
};

const parseSlot = (
  slotDir: string,
  slot: string,
  vars: Record<string, string>,
  errors: string[],
): SlotConfig | null => {
  let text: string;
  try {
    text = fs.readFileSync(path.join(slotDir, SLOT_CONFIG_FILE), 'utf-8');
  } catch (error) {
    errors.push(
      `slot ${slot}: cannot read ${SLOT_CONFIG_FILE} (${errorCode(error)})`,
    );
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    errors.push(
      `slot ${slot}: ${SLOT_CONFIG_FILE} is not valid JSON${jsonErrorLocation(error)}`,
    );
    return null;
  }

  const unresolved: string[] = [];
  const expanded = expandVariables(raw, vars, unresolved);
  if (unresolved.length) {
    for (const problem of unresolved) errors.push(`slot ${slot}: ${problem}`);
    return null;
  }

  const parsed = slotConfigSchema.safeParse(expanded);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push(`slot ${slot}: ${formatPath(issue.path)}: ${issue.message}`);
    }
    return null;
  }

  return parsed.data;
};

const toConfig = (slotDir: string, slot: string, data: SlotConfig): TConfig => {
  const logDir = path.resolve(slotDir, data.logDir);
  return {
    id: data.id,
    serverId: data.server_id,
    slot,
    host: data.rcon.host,
    port: data.rcon.port,
    password: data.rcon.password,
    logDir,
    logFilePath: path.join(logDir, 'SquadGame.log'),
    adminsFilePath: path.resolve(
      slotDir,
      data.adminsFile ?? path.join('config', 'Admins.cfg'),
    ),
    mapsName: data.mapsName,
    mapsRegExp: data.mapsRegExp,
    db: data.db,
    database: data.database,
    plugins: data.plugins as TPlugin[],
  };
};

const rejectDuplicates = (
  parsed: { slot: string; data: SlotConfig }[],
  field: 'server_id' | 'id',
  invalid: Set<string>,
  errors: string[],
): void => {
  const bySlot = new Map<string | number, string[]>();
  for (const { slot, data } of parsed) {
    const slots = bySlot.get(data[field]) ?? [];
    slots.push(slot);
    bySlot.set(data[field], slots);
  }

  for (const slots of bySlot.values()) {
    if (slots.length < 2) continue;
    for (const slot of slots) {
      const others = slots.filter((other) => other !== slot).join(', ');
      errors.push(`slot ${slot}: ${field}: also used by slot ${others}`);
      invalid.add(slot);
    }
  }
};

/**
 * Reads `<slotsDir>/<slot>/rnsquadjs.json` of every slot. `${NAME}` is taken
 * from `common.env`, overridden by `slots_<slot>.env`, both in the credentials
 * directory; the process environment is never used. A broken slot is left
 * out and reported, the others still load.
 */
export const loadSlotConfigs = (
  opts: LoadSlotConfigsOptions = {},
): LoadSlotConfigsResult => {
  const slotsDir =
    opts.slotsDir ?? process.env.RNSQUADJS_SLOTS_DIR ?? DEFAULT_SLOTS_DIR;
  const credentialsDir =
    opts.credentialsDir ?? process.env.CREDENTIALS_DIRECTORY;
  const errors: string[] = [];

  const common = readEnvFile(credentialsDir, COMMON_ENV_FILE, errors);
  const parsed: { slot: string; data: SlotConfig }[] = [];

  for (const slot of listSlots(slotsDir, errors)) {
    const vars = {
      ...common,
      ...readEnvFile(credentialsDir, `slots_${slot}.env`, errors),
    };
    const data = parseSlot(path.join(slotsDir, slot), slot, vars, errors);
    if (data) parsed.push({ slot, data });
  }

  const invalid = new Set<string>();
  rejectDuplicates(parsed, 'server_id', invalid, errors);
  rejectDuplicates(parsed, 'id', invalid, errors);

  const configs = parsed
    .filter(({ slot }) => !invalid.has(slot))
    .map(({ slot, data }) => toConfig(path.join(slotsDir, slot), slot, data));

  return { slotsDir, configs, errors };
};

/** Validates every slot config without opening any connection. */
export const checkConfigs = (
  opts: LoadSlotConfigsOptions = {},
): CheckConfigsResult => {
  const { slotsDir, configs, errors } = loadSlotConfigs(opts);
  const lines = configs.map((config) => {
    const enabled = config.plugins.filter((plugin) => plugin.enabled).length;
    return `slot ${config.slot}: ok (server ${config.serverId}, id ${config.id}, ${enabled} of ${config.plugins.length} plugins enabled)`;
  });
  lines.push(...errors);

  const ok = errors.length === 0;
  if (ok && configs.length === 0) lines.push(`no slots in ${slotsDir}`);
  lines.push(
    ok
      ? `${configs.length} slot config(s) valid`
      : `${errors.length} error(s), ${configs.length} slot config(s) valid`,
  );

  return { ok, lines };
};
