#!/usr/bin/env node
import { stats } from '../src/stats.js';
const numbers = process.argv.slice(2).map(Number);
const result = stats(numbers);
console.log(`count=${result.count} sum=${result.sum} mean=${result.mean}`);
