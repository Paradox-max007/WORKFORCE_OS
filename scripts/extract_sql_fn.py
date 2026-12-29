#!/usr/bin/env python3
"""Extract a single SQL function definition (by header line) from a file."""
import re
import sys

def extract(path, start_line):
    with open(path) as f:
        lines = f.readlines()
    # find function end: the first line that is exactly 'end; $$;' at or after start
    out = []
    for i in range(start_line - 1, len(lines)):
        out.append(lines[i])
        if lines[i].rstrip() == 'end; $$;':
            return ''.join(out)
    raise RuntimeError('no end found')

if __name__ == '__main__':
    path, start_line = sys.argv[1], int(sys.argv[2])
    sys.stdout.write(extract(path, start_line))
