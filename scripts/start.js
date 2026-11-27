// Терминал VS Code выставляет ELECTRON_RUN_AS_NODE=1, из-за чего Electron стартует как обычный Node.
const { spawn } = require('child_process');
const electron = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, ['.'], { stdio: 'inherit', env, cwd: require('path').join(__dirname, '..') });
child.on('exit', (code) => process.exit(code ?? 0));
