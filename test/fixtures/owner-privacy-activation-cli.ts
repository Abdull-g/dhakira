import { runOwnerCommand } from '../../src/cli-owner.js'

process.exitCode = await runOwnerCommand(process.argv.slice(3), { port: Number(process.argv[2]) })
