import { describe, expect, it } from 'vitest';
import { parseEnvFile } from './env';

describe('parseEnvFile', () => {
  it('parses key=value lines, skipping comments and blank lines', () => {
    expect(parseEnvFile('A=1\n# comment\n\n  B = two \r\n')).toEqual({
      A: '1',
      B: 'two',
    });
  });

  it('strips matching quotes and keeps = inside values', () => {
    expect(parseEnvFile(`A="x y"\nB='z'\nC=mongodb://u:p@h/?a=b\nD="`)).toEqual(
      { A: 'x y', B: 'z', C: 'mongodb://u:p@h/?a=b', D: '"' },
    );
  });

  it('lets a later key win and ignores lines without a key or =', () => {
    expect(parseEnvFile('A=1\nA=2\n=orphan\nnoequals\n')).toEqual({ A: '2' });
  });

  it('does not touch process.env', () => {
    parseEnvFile('PARSE_ENV_FILE_PROBE=1');
    expect(process.env.PARSE_ENV_FILE_PROBE).toBeUndefined();
  });
});
