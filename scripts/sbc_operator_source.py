"""Read an SBC root operator with its function files inlined.

The operators source scripts/sbc-rolling/*.sh and scripts/sbc-hardening/*.sh
where those functions used to be. Tests that read an operator's text read
the whole script in the order the shell runs it.
"""

import re
from pathlib import Path

PART_LINE = re.compile(r'\. "\$ROOT_DIR/(scripts/sbc-(?:rolling|hardening)/[a-z0-9-]+\.sh)"\r?')


def read_operator_source(script: Path) -> str:
    project = script.parent.parent
    lines = []
    for line in script.read_text(encoding='utf-8').split('\n'):
        part = PART_LINE.fullmatch(line)
        lines.append(
            (project / part.group(1)).read_text(encoding='utf-8').removesuffix('\n').removesuffix('\r')
            if part else line
        )
    return '\n'.join(lines)
