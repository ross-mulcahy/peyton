#!/usr/bin/env node
import { stats } from '../src/stats.js';
const args = process.argv.slice(2), json = args.includes('--json');
const values = args.filter(arg => arg !== '--json');
if (values.some(value => value.trim() === '' || !Number.isFinite(Number(value)))) { console.error('Not a number: ' + values.find(value => value.trim() === '' || !Number.isFinite(Number(value)))); process.exit(2); }
const result = stats(values.map(Number));
console.log(json ? JSON.stringify(result) : `count=${result.count} sum=${result.sum} mean=${result.mean}`);
