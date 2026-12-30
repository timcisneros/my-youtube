// Executed by the pinned Node runtime with the same permission restrictions
// as yt-dlp. Keep the compiled public program, never a request's JS globals.
const vm = require('node:vm');
const readline = require('node:readline');
const bootstrap = new vm.Script('var console = {log: value => { globalThis.__output = value; }};');
let program;
readline.createInterface({ input: process.stdin }).on('line', line => {
  try {
    const { source, input } = JSON.parse(line);
    if (source) program = new vm.Script(source);
    const context = vm.createContext(Object.assign(Object.create(null), { __input: input }), { microtaskMode: 'afterEvaluate' });
    bootstrap.runInContext(context);
    program.runInContext(context, { timeout: 5000 });
    const output = context.__output;
    if (typeof output !== 'string' || output.length > 1024 * 1024) throw new Error('Invalid output');
    process.stdout.write(JSON.stringify(output) + '\n');
  } catch {
    process.stdout.write('null\n');
  }
});
