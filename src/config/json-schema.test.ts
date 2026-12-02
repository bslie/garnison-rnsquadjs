import { describe, expect, it } from 'vitest';
import { slotConfigJsonSchema } from './json-schema';

type Schema = {
  required: string[];
  additionalProperties: boolean;
  properties: Record<string, Record<string, unknown>>;
};

const schema = () => slotConfigJsonSchema() as unknown as Schema;

describe('slotConfigJsonSchema', () => {
  it('is deterministic', () => {
    expect(JSON.stringify(slotConfigJsonSchema(), null, 2)).toBe(
      JSON.stringify(slotConfigJsonSchema(), null, 2),
    );
  });

  it('requires the identity, rcon and log directory', () => {
    expect(schema().required).toEqual(
      expect.arrayContaining(['server_id', 'id', 'rcon', 'logDir']),
    );
  });

  it('rejects unknown top-level keys', () => {
    expect(schema().additionalProperties).toBe(false);
  });

  it('describes server_id as a uuid', () => {
    expect(schema().properties.server_id).toMatchObject({
      type: 'string',
      format: 'uuid',
    });
  });

  it('keeps plugin options free-form', () => {
    const plugins = schema().properties.plugins as unknown as {
      items: { properties: { options: { additionalProperties: unknown } } };
    };
    expect(plugins.items.properties.options.additionalProperties).not.toBe(
      false,
    );
  });
});
