// The SBC rolling operator keeps its functions in scripts/sbc-rolling/ and
// sources each file where its functions used to be. Tests that read the
// operator's text read it with those files inlined, so they see the whole
// script in the order the shell runs it.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const partLine = /^\. "\$ROOT_DIR\/(scripts\/sbc-rolling\/[a-z0-9-]+\.sh)"\r?$/;

export async function readOperatorSource(scriptPath) {
  const projectDirectory = join(dirname(scriptPath), '..');
  const lines = (await readFile(scriptPath, 'utf8')).split('\n');
  const inlined = await Promise.all(lines.map(async (line) => {
    const part = partLine.exec(line);
    return part
      ? (await readFile(join(projectDirectory, part[1]), 'utf8')).replace(/\r?\n$/, '')
      : line;
  }));
  return inlined.join('\n');
}
