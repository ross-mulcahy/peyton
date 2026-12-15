import { supports } from './src/adapter.js';
console.log(JSON.stringify({ format: 'csv', supported: supports('csv') }));
process.exitCode = supports('csv') ? 0 : 1;
