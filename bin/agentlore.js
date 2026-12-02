#!/usr/bin/env node
import { main } from '../src/cli.js'

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code },
  () => { process.exitCode = process.argv[2] === 'hook' || process.argv[2] === 'background' ? 0 : 2 },
)
