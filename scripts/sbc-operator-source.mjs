// The two SBC root operators keep their functions in scripts/sbc-rolling/
// and scripts/sbc-hardening/, and source each file where its functions
// used to be. Tests that read an operator's text read it with those files
// inlined, so they see the whole script in the order the shell runs it.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const partLine = /^\. "\$ROOT_DIR\/(scripts\/sbc-(?:rolling|hardening)\/[a-z0-9-]+\.sh)"\r?$/;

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

// The operator file as it is, and each function file it sources, for tests
// that build a project fixture laid out like the production checkout.
export async function readOperatorFiles(scriptPath) {
  const projectDirectory = join(dirname(scriptPath), '..');
  const script = await readFile(scriptPath, 'utf8');
  const parts = await Promise.all(script.split('\n').flatMap((line) => {
    const part = partLine.exec(line);
    return part
      ? [readFile(join(projectDirectory, part[1]), 'utf8').then((text) => ({ path: part[1], text }))]
      : [];
  }));
  return { script, parts };
}
