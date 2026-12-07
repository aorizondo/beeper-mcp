/**
 * Runs the fake Beeper as a standalone process for the gateway test, printing its URL on the
 * first line. It is Bun, like the test suite.
 */

import { startFakeBeeper } from "./fake-beeper.js"

const fake = startFakeBeeper()
process.stdout.write(`${fake.url}\n`)
const stop = () => {
  fake.stop()
  process.exit(0)
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
