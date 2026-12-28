import { execFileSync } from 'node:child_process';

// Resolve the interpreter before subprocess tests override PATH to simulate
// missing commands. Keep virtual environments selected by PYTHON intact.
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
export const PYTHON_EXE = execFileSync(python, ['-c', 'import sys; print(sys.executable)'], {
  encoding: 'utf8',
}).trim();
