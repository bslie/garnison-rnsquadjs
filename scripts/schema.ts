import { slotConfigJsonSchema } from '../src/config/json-schema';

process.stdout.write(`${JSON.stringify(slotConfigJsonSchema(), null, 2)}\n`);
