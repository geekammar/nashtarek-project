import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const drizzleDir = fileURLToPath(new URL('../../drizzle', import.meta.url));

function scanBoundPlaceholders(sqlText: string): string[] {
  const findings: string[] = [];
  const token = /'(?:[^']|'')*'|(\$\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(sqlText)) !== null) {
    if (match[1]) {
      const line = sqlText.slice(0, match.index).split('\n').length;
      findings.push(`line ${line}: ${match[1]}`);
    }
  }
  return findings;
}

test('versioned migration SQL contains no unbound parameter placeholders', () => {
  const files = readdirSync(drizzleDir).filter((file) => file.endsWith('.sql'));
  assert.ok(files.length > 0, 'no versioned migration SQL found in drizzle/');
  const findings = files.flatMap((file) =>
    scanBoundPlaceholders(readFileSync(`${drizzleDir}/${file}`, 'utf8')).map((found) => `${file} ${found}`));
  assert.deepEqual(
    findings,
    [],
    'DDL cannot bind parameters: regenerate after inlining literal values in the schema source',
  );
});
