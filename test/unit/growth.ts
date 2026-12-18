/**
 * Measures how much longer a feature takes on 10 times the input, for the growth tests of the
 * language server's features. Linear growth gives a ratio near 10, quadratic about 100, and the
 * tests allow at most `MAX_RATIO`.
 *
 * Each sample repeats the call until it takes at least `SAMPLE_MS` of processor time, so a
 * garbage collection or a timer tick is a small part of it, and other processes on a busy machine
 * do not count. The small and the large input take turns, a pair at a time. One pair is enough
 * when the ratio is well below the limit; otherwise more are taken, up to `MAX_ROUNDS`, and the
 * fastest sample of each input counts: noise passes, but quadratic growth stays far above the
 * limit in every round.
 *
 * Set `GROWTH_LOG=1` to print every ratio.
 */
export const MAX_RATIO = 30
const SAMPLE_MS = 20
const MAX_ROUNDS = 5

type Run = () => unknown

/**
 * The processor time in milliseconds that `times` calls take. Processor time rather than time
 * on the clock, so that the time other processes have the processor does not count.
 */
async function sample(run: Run, times: number): Promise<number> {
  const started = process.cpuUsage()
  for (let i = 0; i < times; i++) {
    const result = run()
    if (result instanceof Promise) await result
  }
  const used = process.cpuUsage(started)
  return (used.user + used.system) / 1000
}

export interface Growth {
  ratio: number
  /** A readable account of the measurement, for the failure message. */
  summary: string
}

export async function growth(name: string, small: Run, large: Run): Promise<Growth> {
  let times = 1
  while ((await sample(small, times)) < SAMPLE_MS) times *= 2
  // Once more each before measuring, so that the code is compiled and optimised for both before
  // any sample counts: otherwise the small one is measured slower than it is.
  await sample(small, times)
  await sample(large, Math.ceil(times / 10))
  let base = Number.POSITIVE_INFINITY
  let grown = Number.POSITIVE_INFINITY
  let rounds = 0
  while (rounds === 0 || (rounds < MAX_ROUNDS && grown / base >= MAX_RATIO / 2)) {
    rounds++
    base = Math.min(base, await sample(small, times))
    grown = Math.min(grown, await sample(large, times))
    // A calibration slowed down by load gives samples that are too short: start over longer.
    if (base < SAMPLE_MS && times < 1_000_000) {
      times = Math.ceil((times * 1.2 * SAMPLE_MS) / base)
      base = Number.POSITIVE_INFINITY
      grown = Number.POSITIVE_INFINITY
      rounds = 0
    }
  }
  const ratio = grown / base
  const summary = `${name}: ${base.toFixed(1)} ms -> ${grown.toFixed(1)} ms over ${times} calls, ${ratio.toFixed(1)} times in ${rounds} rounds`
  if (process.env.GROWTH_LOG) console.log(summary)
  return { ratio, summary }
}
