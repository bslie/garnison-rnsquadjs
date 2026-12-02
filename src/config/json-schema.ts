import { zodToJsonSchema } from 'zod-to-json-schema';
import { slotConfigSchema } from './schema';

/** JSON Schema of `rnsquadjs.json`, consumed by the panel's config editor. */
export function slotConfigJsonSchema() {
  return zodToJsonSchema(
    // zod-to-json-schema 3.25 types its input against `zod/v3`, which tsc
    // cannot reconcile with the `zod` entry point of the same package.
    slotConfigSchema as never,
    { target: 'jsonSchema7', $refStrategy: 'none' },
  );
}
