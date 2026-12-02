import { z } from 'zod';

export const pluginRefSchema = z
  .object({
    name: z.string().min(1),
    enabled: z.boolean().default(false),
    options: z.record(z.unknown()).default({}),
  })
  .strict();

export const rconSchema = z
  .object({
    host: z.string().min(1).default('127.0.0.1'),
    port: z.number().int().min(1).max(65535),
    password: z.string().min(1),
  })
  .strict();

/** One slot's `rnsquadjs.json`. */
export const slotConfigSchema = z
  .object({
    server_id: z.string().uuid(),
    /** `servers.rns_id` of the panel: the key of the server's MongoDB records. */
    id: z.number().int().positive(),
    rcon: rconSchema,
    logDir: z.string().min(1),
    /** Defaults to `<slot dir>/config/Admins.cfg`. */
    adminsFile: z.string().min(1).optional(),
    mapsName: z.string().min(1).default('vanilla.json'),
    mapsRegExp: z.string().optional(),
    db: z.string().optional(),
    database: z.string().optional(),
    plugins: z.array(pluginRefSchema).default([]),
  })
  .strict();

export type PluginRef = z.infer<typeof pluginRefSchema>;
export type SlotConfig = z.infer<typeof slotConfigSchema>;
